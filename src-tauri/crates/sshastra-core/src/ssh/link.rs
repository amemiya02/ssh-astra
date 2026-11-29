//! A Connection's transport stream that the app can cut: once cut, every
//! read and write on it fails at once, even one already waiting on a server
//! that went silent, so the SSH session ends and everything on it sees the
//! Connection drop. Used when a Connection suspected lost stays silent
//! through its grace period (`ssh::health`), and when the user gives up on
//! one.

use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

/// Cuts the [`Severable`] streams made with it.
#[derive(Debug, Default)]
pub(crate) struct LinkCut {
    cut: AtomicBool,
    /// The tasks waiting to read and to write.
    wakers: Mutex<[Option<Waker>; 2]>,
}

#[derive(Clone, Copy)]
enum Side {
    Read = 0,
    Write = 1,
}

impl LinkCut {
    pub(crate) fn cut(&self) {
        self.cut.store(true, Ordering::SeqCst);
        let wakers = std::mem::take(&mut *self.wakers.lock().unwrap_or_else(|p| p.into_inner()));
        for waker in wakers.into_iter().flatten() {
            waker.wake();
        }
    }

    pub(crate) fn is_cut(&self) -> bool {
        self.cut.load(Ordering::SeqCst)
    }

    /// Fails if cut; otherwise makes sure a cut wakes this task.
    fn check(&self, cx: &Context<'_>, side: Side) -> io::Result<()> {
        if self.is_cut() {
            return Err(cut_error());
        }
        let mut wakers = self.wakers.lock().unwrap_or_else(|p| p.into_inner());
        let slot = &mut wakers[side as usize];
        if !slot.as_ref().is_some_and(|w| w.will_wake(cx.waker())) {
            *slot = Some(cx.waker().clone());
        }
        drop(wakers);
        // A cut between the first look and the registration.
        if self.is_cut() {
            return Err(cut_error());
        }
        Ok(())
    }
}

fn cut_error() -> io::Error {
    io::Error::new(io::ErrorKind::ConnectionAborted, "the Connection was cut")
}

/// `inner`, until its [`LinkCut`] cuts it.
pub(crate) struct Severable<S> {
    inner: S,
    cut: Arc<LinkCut>,
}

impl<S> Severable<S> {
    pub(crate) fn new(inner: S, cut: Arc<LinkCut>) -> Self {
        Self { inner, cut }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for Severable<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        self.cut.check(cx, Side::Read)?;
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Severable<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.cut.check(cx, Side::Write)?;
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.cut.check(cx, Side::Write)?;
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        // Shutting a cut stream down has nothing left to do.
        if self.cut.is_cut() {
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn a_cut_ends_a_read_waiting_on_a_silent_peer() {
        let (ours, _silent_peer) = tokio::io::duplex(64);
        let cut = Arc::new(LinkCut::default());
        let mut stream = Severable::new(ours, Arc::clone(&cut));
        let read = tokio::spawn(async move {
            let mut buf = [0; 8];
            stream.read(&mut buf).await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(!read.is_finished(), "nothing to read yet");
        cut.cut();
        let result = tokio::time::timeout(Duration::from_secs(1), read)
            .await
            .expect("the cut wakes the read")
            .unwrap();
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::ConnectionAborted);
    }

    #[tokio::test]
    async fn a_cut_ends_a_write_blocked_on_a_full_pipe() {
        let (ours, _silent_peer) = tokio::io::duplex(4);
        let cut = Arc::new(LinkCut::default());
        let mut stream = Severable::new(ours, Arc::clone(&cut));
        let write = tokio::spawn(async move { stream.write_all(&[0; 64]).await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(!write.is_finished(), "the peer reads nothing");
        cut.cut();
        let result = tokio::time::timeout(Duration::from_secs(1), write)
            .await
            .expect("the cut wakes the write")
            .unwrap();
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn an_uncut_stream_passes_bytes_through() {
        let (ours, mut peer) = tokio::io::duplex(64);
        let mut stream = Severable::new(ours, Arc::default());
        stream.write_all(b"ping").await.unwrap();
        let mut buf = [0; 4];
        peer.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, b"ping");
    }
}
