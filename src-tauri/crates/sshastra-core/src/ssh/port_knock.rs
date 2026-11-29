//! Sends a Host's port knocking sequence ([`PortKnock`]) before the first
//! hop's TCP connect, and tells whether the SSH port answered afterwards.
//!
//! A TCP knock is a connection attempt (its SYN is the knock; whether the
//! port refuses, drops or accepts it does not matter), a UDP knock one
//! datagram. Knocking time comes before the TCP connect timeout and the
//! handshake budget, so it eats neither.

use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::{TcpStream, UdpSocket};

use super::ConnectError;
use crate::hosts::{KnockProtocol, PortKnock};

/// How long one TCP knock waits for the port before moving on. The SYN is
/// out at once; a port that drops it would otherwise hold the sequence.
const TCP_KNOCK_WAIT: Duration = Duration::from_millis(250);

/// Knocks on `address`'s ports in order, waiting the sequence's delay after
/// each one. Returns the address it knocked on, which the SSH connection
/// must use too: a knock opens the port to one source and destination.
pub(crate) async fn knock(address: &str, sequence: &PortKnock) -> Result<SocketAddr, ConnectError> {
    let target = tokio::net::lookup_host((address, 0))
        .await
        .ok()
        .and_then(|mut found| found.next())
        .ok_or_else(|| ConnectError::PortKnockFailed {
            reason: "the Host address did not resolve".into(),
        })?;
    let delay = Duration::from_millis(u64::from(sequence.delay_ms));
    for knock in &sequence.ports {
        let to = SocketAddr::new(target.ip(), knock.port);
        let sent = match knock.protocol {
            KnockProtocol::Tcp => knock_tcp(to).await,
            KnockProtocol::Udp => knock_udp(to).await,
        };
        sent.map_err(|error| ConnectError::PortKnockFailed {
            reason: format!("port {}: {error}", knock.port),
        })?;
        tokio::time::sleep(delay).await;
    }
    Ok(target)
}

async fn knock_tcp(to: SocketAddr) -> io::Result<()> {
    match tokio::time::timeout(TCP_KNOCK_WAIT, TcpStream::connect(to)).await {
        // Accepted, refused or still waiting: the knock reached the wire.
        Err(_) | Ok(Ok(_)) => Ok(()),
        Ok(Err(error)) if reached_the_wire(&error) => Ok(()),
        Ok(Err(error)) => Err(error),
    }
}

async fn knock_udp(to: SocketAddr) -> io::Result<()> {
    let local: SocketAddr = if to.is_ipv4() {
        ([0, 0, 0, 0], 0).into()
    } else {
        ([0u16; 8], 0).into()
    };
    let socket = UdpSocket::bind(local).await?;
    socket.send_to(&[0], to).await.map(|_| ())
}

/// A failed attempt whose SYN still went out: the Host or a firewall
/// answered it.
fn reached_the_wire(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::ConnectionRefused | io::ErrorKind::ConnectionReset | io::ErrorKind::TimedOut
    )
}

/// After knocking, a connect that failed before the SSH server said a word
/// failed because the port stayed closed: the knocks were wrong, too slow or
/// too fast, or did not arrive.
pub(crate) fn closed_after_knocking(error: ConnectError, heard: &Heard) -> ConnectError {
    match error {
        ConnectError::Unreachable(_) | ConnectError::TimedOut | ConnectError::Protocol(_)
            if !heard.anything() =>
        {
            ConnectError::PortKnockClosed {
                reason: error.to_string(),
            }
        }
        other => other,
    }
}

/// Whether any byte arrived on a stream ([`Listening`]).
#[derive(Debug, Clone, Default)]
pub(crate) struct Heard(Arc<AtomicBool>);

impl Heard {
    pub(crate) fn anything(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

/// A stream that records in [`Heard`] when the server first says anything.
pub(crate) struct Listening<S> {
    inner: S,
    heard: Heard,
}

impl<S> Listening<S> {
    pub(crate) fn new(inner: S) -> (Self, Heard) {
        let heard = Heard::default();
        (
            Self {
                inner,
                heard: heard.clone(),
            },
            heard,
        )
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for Listening<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let before = buf.filled().len();
        let polled = Pin::new(&mut self.inner).poll_read(cx, buf);
        if buf.filled().len() > before {
            self.heard.0.store(true, Ordering::Relaxed);
        }
        polled
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Listening<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hosts::KnockPort;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn knocks_arrive_in_order_at_the_hosts_ports() {
        let first = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let second = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let sequence = PortKnock {
            ports: vec![
                KnockPort {
                    port: first.local_addr().unwrap().port(),
                    protocol: KnockProtocol::Tcp,
                },
                KnockPort {
                    port: second.local_addr().unwrap().port(),
                    protocol: KnockProtocol::Udp,
                },
            ],
            delay_ms: 0,
        };

        let target = knock("127.0.0.1", &sequence).await.unwrap();

        assert_eq!(target.ip().to_string(), "127.0.0.1");
        first.accept().await.unwrap();
        let mut datagram = [0u8; 8];
        second.recv_from(&mut datagram).await.unwrap();
    }

    #[tokio::test]
    async fn a_closed_knock_port_still_counts_as_knocked() {
        let closed = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = closed.local_addr().unwrap().port();
        drop(closed);
        let sequence = PortKnock {
            ports: vec![KnockPort {
                port,
                protocol: KnockProtocol::Tcp,
            }],
            delay_ms: 0,
        };

        assert!(knock("127.0.0.1", &sequence).await.is_ok());
    }

    #[tokio::test]
    async fn a_silent_port_after_knocking_is_reported_as_closed() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { drop(listener.accept().await.unwrap()) });
        let (mut stream, heard) = Listening::new(TcpStream::connect(address).await.unwrap());
        server.await.unwrap();
        let _ = stream.read(&mut [0u8; 8]).await;

        let error = closed_after_knocking(ConnectError::Protocol("eof".into()), &heard);

        assert!(
            matches!(error, ConnectError::PortKnockClosed { .. }),
            "{error:?}"
        );
    }

    #[tokio::test]
    async fn a_server_that_spoke_keeps_its_own_error() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            socket.write_all(b"SSH-2.0-test\r\n").await.unwrap();
        });
        let (mut stream, heard) = Listening::new(TcpStream::connect(address).await.unwrap());
        server.await.unwrap();
        let _ = stream.read(&mut [0u8; 32]).await;

        for error in [
            ConnectError::Protocol("eof".into()),
            ConnectError::AuthenticationFailed,
        ] {
            let kept = closed_after_knocking(error, &heard);
            assert!(
                !matches!(kept, ConnectError::PortKnockClosed { .. }),
                "{kept:?}"
            );
        }
    }
}
