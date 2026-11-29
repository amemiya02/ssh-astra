//! The `scp` protocol's server modes, as Limited file access drives them:
//! `scp -f` sends one file, `scp -t` receives one. Each byte stream is a
//! file's contents between a header and a status byte; every step is
//! acknowledged with a zero byte, and the other side answers a refusal with
//! `\x01` or `\x02` and a line of text.

use std::io;
use std::pin::Pin;
use std::task::{ready, Context, Poll};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf, Take};

use super::super::packed::Stalling;
use crate::ssh::{BoxFuture, ExecError, ExecOutput, ExecStream};

/// How long the end of a copy may take once its last byte went through.
const FINISH_TIMEOUT: Duration = Duration::from_secs(30);

/// The longest line of text `scp` sends.
const LINE_LIMIT: usize = 4096;

type Input = Box<dyn AsyncWrite + Send + Unpin>;
type Output = Box<dyn AsyncRead + Send + Unpin>;
type Finish = BoxFuture<'static, Result<ExecOutput, ExecError>>;

/// One running `scp` command: its stdin, stdout, and the wait for its exit
/// status (dropping which ends the command).
pub(super) struct Exchange {
    pub stdin: Input,
    pub stdout: Output,
    pub finish: Finish,
}

impl Exchange {
    /// `stream`'s ends, each failing once it stands still for a minute.
    pub(super) fn of(mut stream: ExecStream) -> Self {
        let stdin: Input = Box::new(Stalling::named(stream.take_stdin(), "the copy"));
        let stdout: Output = Box::new(Stalling::named(stream.take_stdout(), "the copy"));
        Self {
            stdin,
            stdout,
            finish: Box::pin(stream.finish(FINISH_TIMEOUT)),
        }
    }
}

#[derive(Debug)]
pub(super) enum ScpError {
    /// What `scp` said instead (`scp: /x: No such file or directory`).
    Refused(String),
    /// The command ended without starting the copy (no `scp`, or the shell
    /// before it refused): how it ended.
    Ended(Result<ExecOutput, ExecError>),
    Io(io::Error),
}

impl From<io::Error> for ScpError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

enum Reply {
    Ok,
    Refused(String),
    /// The command closed its output before answering.
    Closed,
}

async fn reply(stdout: &mut Output) -> io::Result<Reply> {
    let mut first = [0];
    if stdout.read(&mut first).await? == 0 {
        return Ok(Reply::Closed);
    }
    match first[0] {
        0 => Ok(Reply::Ok),
        1 | 2 => Ok(Reply::Refused(line(stdout).await?)),
        other => Err(invalid(format!("scp answered {other:#04x}"))),
    }
}

/// The rest of a line, without its line break.
async fn line(stdout: &mut Output) -> io::Result<String> {
    let mut text = Vec::new();
    loop {
        let mut byte = [0];
        if stdout.read(&mut byte).await? == 0 || byte[0] == b'\n' {
            break;
        }
        if text.len() == LINE_LIMIT {
            return Err(invalid("scp sent an overlong line".into()));
        }
        text.push(byte[0]);
    }
    Ok(String::from_utf8_lossy(&text).trim().to_owned())
}

fn invalid(message: String) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

/// Starts receiving the file `scp -f` sends: its size, and a reader that
/// gives exactly that many bytes and then the end of the file once `scp`
/// confirms it read them all.
pub(super) async fn download(exchange: Exchange) -> Result<(u64, ScpReader), ScpError> {
    let Exchange {
        mut stdin,
        mut stdout,
        finish,
    } = exchange;
    // A command that already ended shows that when its output is read.
    let _ = stdin.write_all(&[0]).await;
    let _ = stdin.flush().await;
    let size = loop {
        let mut kind = [0];
        if stdout.read(&mut kind).await? == 0 {
            return Err(ScpError::Ended(finish.await));
        }
        let text = line(&mut stdout).await?;
        match kind[0] {
            1 | 2 => return Err(ScpError::Refused(text)),
            // Times (only sent with -p): acknowledged and passed over.
            b'T' => {}
            b'C' => break header_size(&text)?,
            b'D' => return Err(ScpError::Refused("not a regular file".into())),
            other => return Err(invalid(format!("scp sent {other:#04x}")).into()),
        }
        stdin.write_all(&[0]).await?;
        stdin.flush().await?;
    };
    stdin.write_all(&[0]).await?;
    stdin.flush().await?;
    Ok((
        size,
        ScpReader {
            data: Some((stdout.take(size), stdin, finish)),
            end: None,
            done: false,
        },
    ))
}

/// The size in a `C<mode> <size> <name>` header.
fn header_size(text: &str) -> io::Result<u64> {
    let mut fields = text.splitn(3, ' ');
    let (mode, size) = (fields.next(), fields.next());
    mode.filter(|m| m.len() == 4 && m.bytes().all(|b| (b'0'..=b'7').contains(&b)))
        .and(size)
        .and_then(|size| size.parse().ok())
        .ok_or_else(|| invalid(format!("scp sent a bad header: {text}")))
}

/// A file `scp -f` is sending.
pub(super) struct ScpReader {
    data: Option<(Take<Output>, Input, Finish)>,
    end: Option<BoxFuture<'static, io::Result<()>>>,
    done: bool,
}

impl AsyncRead for ScpReader {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = &mut *self;
        loop {
            if this.done || buf.remaining() == 0 {
                return Poll::Ready(Ok(()));
            }
            if let Some(end) = this.end.as_mut() {
                let result = ready!(end.as_mut().poll(cx));
                this.end = None;
                this.done = result.is_ok();
                return Poll::Ready(result);
            }
            let Some((data, ..)) = this.data.as_mut() else {
                return Poll::Ready(Err(io::Error::other("the copy failed")));
            };
            if data.limit() == 0 {
                let (data, stdin, finish) = this.data.take().expect("still reading");
                this.end = Some(Box::pin(confirm_download(data.into_inner(), stdin, finish)));
                continue;
            }
            let before = buf.filled().len();
            ready!(Pin::new(data).poll_read(cx, buf))?;
            if buf.filled().len() == before {
                this.data = None;
                return Poll::Ready(Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "the file ended early",
                )));
            }
            return Poll::Ready(Ok(()));
        }
    }
}

/// `scp` follows the contents with a status: a failed read on the Host
/// shows only there.
async fn confirm_download(mut stdout: Output, mut stdin: Input, finish: Finish) -> io::Result<()> {
    match reply(&mut stdout).await? {
        Reply::Ok => {}
        Reply::Refused(text) => return Err(io::Error::other(text)),
        Reply::Closed => {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "scp ended before confirming the file",
            ))
        }
    }
    stdin.write_all(&[0]).await?;
    let _ = stdin.shutdown().await;
    // The contents are confirmed; how the command exits adds nothing.
    let _ = finish.await;
    Ok(())
}

/// Starts sending a file of exactly `size` bytes to `scp -t`.
pub(super) async fn upload(exchange: Exchange, size: u64) -> Result<ScpWriter, ScpError> {
    let Exchange {
        mut stdin,
        mut stdout,
        finish,
    } = exchange;
    match reply(&mut stdout).await? {
        Reply::Ok => {}
        Reply::Refused(text) => return Err(ScpError::Refused(text)),
        Reply::Closed => return Err(ScpError::Ended(finish.await)),
    }
    // The target is the file's whole path, so the name here is not used;
    // the mode applies only to a file `scp` creates, under the umask.
    stdin
        .write_all(format!("C0666 {size} f\n").as_bytes())
        .await?;
    stdin.flush().await?;
    match reply(&mut stdout).await? {
        Reply::Ok => {}
        Reply::Refused(text) => return Err(ScpError::Refused(text)),
        Reply::Closed => return Err(ScpError::Ended(finish.await)),
    }
    Ok(ScpWriter {
        open: Some((stdin, stdout, finish)),
        end: None,
        size,
        written: 0,
    })
}

/// A file on its way to `scp -t`. Exactly the announced number of bytes
/// must be written before `shutdown`, which waits for `scp` to confirm it.
pub(super) struct ScpWriter {
    open: Option<(Input, Output, Finish)>,
    end: Option<BoxFuture<'static, io::Result<()>>>,
    size: u64,
    written: u64,
}

fn closed() -> io::Error {
    io::Error::other("the copy has ended")
}

impl AsyncWrite for ScpWriter {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let this = &mut *self;
        let Some((stdin, ..)) = this.open.as_mut() else {
            return Poll::Ready(Err(closed()));
        };
        if buf.len() as u64 > this.size - this.written {
            return Poll::Ready(Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "more bytes than the file was announced with",
            )));
        }
        let n = ready!(Pin::new(stdin).poll_write(cx, buf))?;
        this.written += n as u64;
        Poll::Ready(Ok(n))
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.open.as_mut() {
            Some((stdin, ..)) => Pin::new(stdin).poll_flush(cx),
            None => Poll::Ready(Ok(())),
        }
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = &mut *self;
        if this.end.is_none() {
            let Some((stdin, stdout, finish)) = this.open.take() else {
                return Poll::Ready(Err(closed()));
            };
            if this.written != this.size {
                // Dropping the command leaves the file as far as it got.
                return Poll::Ready(Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    format!(
                        "{} of {} bytes were written before the end",
                        this.written, this.size
                    ),
                )));
            }
            this.end = Some(Box::pin(confirm_upload(stdin, stdout, finish)));
        }
        let end = this.end.as_mut().expect("set above");
        let result = ready!(end.as_mut().poll(cx));
        Poll::Ready(result)
    }
}

async fn confirm_upload(mut stdin: Input, mut stdout: Output, finish: Finish) -> io::Result<()> {
    stdin.write_all(&[0]).await?;
    stdin.flush().await?;
    match reply(&mut stdout).await? {
        Reply::Ok => {}
        Reply::Refused(text) => return Err(io::Error::other(text)),
        Reply::Closed => {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "scp ended before confirming the file",
            ))
        }
    }
    let _ = stdin.shutdown().await;
    match finish.await {
        Ok(output) if output.status == 0 => Ok(()),
        Ok(output) => Err(io::Error::other(format!(
            "scp exited with status {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ))),
        Err(error) => Err(io::Error::other(error)),
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::{duplex, DuplexStream};

    use super::*;

    /// An `scp` stand-in: what the client sends comes out of `from_client`,
    /// what is written to `to_client` reaches it.
    struct Server {
        from_client: DuplexStream,
        to_client: DuplexStream,
    }

    fn scripted(status: u32) -> (Exchange, Server) {
        let (stdin, from_client) = duplex(1 << 16);
        let (to_client, stdout) = duplex(1 << 16);
        let exchange = Exchange {
            stdin: Box::new(stdin),
            stdout: Box::new(stdout),
            finish: Box::pin(async move {
                Ok(ExecOutput {
                    stdout: Vec::new(),
                    stderr: b"scp: refused".to_vec(),
                    status,
                })
            }),
        };
        (
            exchange,
            Server {
                from_client,
                to_client,
            },
        )
    }

    impl Server {
        async fn expect(&mut self, bytes: &[u8]) {
            let mut got = vec![0; bytes.len()];
            self.from_client.read_exact(&mut got).await.unwrap();
            assert_eq!(got, bytes);
        }

        async fn send(&mut self, bytes: &[u8]) {
            self.to_client.write_all(bytes).await.unwrap();
        }
    }

    #[tokio::test]
    async fn a_download_gives_the_contents_once_scp_confirms_them() {
        let (exchange, mut server) = scripted(0);
        let host = tokio::spawn(async move {
            server.expect(&[0]).await;
            server.send(b"C0640 11 a b\n").await;
            server.expect(&[0]).await;
            server.send(b"hello\nworld\0").await;
            server.expect(&[0]).await;
            server
        });
        let (size, mut reader) = download(exchange).await.unwrap();
        let mut data = Vec::new();
        reader.read_to_end(&mut data).await.unwrap();
        assert_eq!((size, data.as_slice()), (11, &b"hello\nworld"[..]));
        host.await.unwrap();
    }

    #[tokio::test]
    async fn a_download_fails_on_a_refusal_or_a_failed_read_on_the_host() {
        let (exchange, mut server) = scripted(1);
        server
            .send(b"\x01scp: /x: No such file or directory\n")
            .await;
        assert!(matches!(
            download(exchange).await,
            Err(ScpError::Refused(text)) if text == "scp: /x: No such file or directory"
        ));

        let (exchange, mut server) = scripted(1);
        server
            .send(b"C0644 3 f\nabc\x01scp: /f: Input/output error\n")
            .await;
        let (_, mut reader) = download(exchange).await.unwrap();
        let error = reader.read_to_end(&mut Vec::new()).await.unwrap_err();
        assert_eq!(error.to_string(), "scp: /f: Input/output error");

        let (exchange, mut server) = scripted(1);
        server.send(b"C0644 3 f\nab").await;
        let Server {
            from_client: _still_reading,
            to_client,
        } = server;
        drop(to_client);
        let (_, mut reader) = download(exchange).await.unwrap();
        let error = reader.read_to_end(&mut Vec::new()).await.unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::UnexpectedEof);
    }

    #[tokio::test]
    async fn a_command_that_ends_at_once_reports_how_it_ended() {
        let (exchange, server) = scripted(127);
        drop(server);
        assert!(matches!(
            download(exchange).await,
            Err(ScpError::Ended(Ok(output))) if output.status == 127
        ));
        let (exchange, server) = scripted(127);
        drop(server);
        assert!(matches!(
            upload(exchange, 1).await,
            Err(ScpError::Ended(Ok(output))) if output.status == 127
        ));
    }

    #[tokio::test]
    async fn an_upload_announces_its_size_and_waits_for_the_confirmation() {
        let (exchange, mut server) = scripted(0);
        let host = tokio::spawn(async move {
            server.send(&[0]).await;
            server.expect(b"C0666 5 f\n").await;
            server.send(&[0]).await;
            server.expect(b"bytes\0").await;
            server.send(&[0]).await;
        });
        let mut writer = upload(exchange, 5).await.unwrap();
        writer.write_all(b"bytes").await.unwrap();
        writer.shutdown().await.unwrap();
        host.await.unwrap();
    }

    #[tokio::test]
    async fn an_upload_refuses_other_sizes_and_reports_refusals() {
        let (exchange, mut server) = scripted(1);
        server.send(&[0]).await;
        server.send(&[0]).await;
        let mut writer = upload(exchange, 2).await.unwrap();
        assert_eq!(
            writer.write_all(b"abc").await.unwrap_err().kind(),
            io::ErrorKind::InvalidInput
        );
        writer.write_all(b"a").await.unwrap();
        assert!(writer.shutdown().await.is_err());

        let (exchange, mut server) = scripted(1);
        server.send(&[0]).await;
        server.send(b"\x01scp: /x: Permission denied\n").await;
        assert!(matches!(
            upload(exchange, 1).await,
            Err(ScpError::Refused(text)) if text.ends_with("Permission denied")
        ));

        let (exchange, mut server) = scripted(1);
        server.send(&[0, 0]).await;
        server.send(b"\x01scp: /x: No space left on device\n").await;
        let mut writer = upload(exchange, 1).await.unwrap();
        writer.write_all(b"a").await.unwrap();
        let error = writer.shutdown().await.unwrap_err();
        assert!(error.to_string().ends_with("No space left on device"));
    }
}
