//! The Host's side of a packed folder transfer: one `tar` command streams a
//! folder's files through a single exec channel instead of a round trip or
//! more per file. [`TransferQueue`](super::TransferQueue) decides when to
//! use it and checks everything a download brings in.

use std::future::Future;
use std::io;
use std::pin::Pin;
use std::task::{ready, Context, Poll};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::time::{sleep, Instant, Sleep};

use super::{FileReader, FileWriter, FsError, FsResult};
use crate::ssh::{shell_quote, BoxFuture, Connection, ExecError, ExecLimits, ExecStream};

/// Asking whether the Host has the tools.
const PROBE_LIMITS: ExecLimits =
    ExecLimits::within(Duration::from_secs(10)).with_output_limit(16 * 1024);

/// Getting the command started.
const START_TIMEOUT: Duration = Duration::from_secs(15);

/// The longest the archive may stand still in either direction.
const STALL_TIMEOUT: Duration = Duration::from_secs(60);

/// Moving an extracted upload into place after its last byte arrived.
const PUBLISH_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// A Host's archive of a folder's entries, as a download reads it.
/// Dropping it ends the command.
pub struct PackedRead {
    pub archive: FileReader,
}

/// An upload's archive on its way into a fresh folder on the Host. Write the
/// archive, shut `archive` down, then await `published`. Dropping either
/// before that ends the command, and the Host discards what it extracted.
pub struct PackedWrite {
    pub archive: FileWriter,
    pub published: BoxFuture<'static, PackedPublished>,
}

/// What an upload's extraction takes from the archive's headers besides
/// the contents. Folders always get the Host's default mode, as SFTP makes them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PackedKeep {
    /// Each entry's modification time; otherwise the time it is extracted.
    pub times: bool,
    /// Each file's exact permission bits; otherwise the Host's umask applies.
    pub permissions: bool,
}

/// How far an upload's publication got: the first `roots` of the roots
/// handed to [`RemoteFs::write_packed`](super::RemoteFs::write_packed) are in
/// place, even when `result` is an error.
#[derive(Debug)]
pub struct PackedPublished {
    pub roots: usize,
    pub result: FsResult<()>,
}

/// Whether the Host can run the commands a packed transfer uses: GNU `tar`
/// (for `--null`, `--hard-dereference` and the GNU format), `mktemp`, `mv`,
/// `find` and `chmod`. A Connection that refuses commands answers no.
pub(super) async fn available(connection: &Connection) -> bool {
    let script = "unset TAR_OPTIONS; for tool in mktemp mv find chmod; do \
                  command -v $tool >/dev/null 2>&1 || exit 1; done; command tar --version";
    match connection
        .exec(&format!("sh -c {}", shell_quote(script)), PROBE_LIMITS)
        .await
    {
        Ok(output) => {
            output.status == 0
                && String::from_utf8_lossy(&output.stdout)
                    .lines()
                    .next()
                    .is_some_and(|line| line.contains("GNU tar"))
        }
        Err(error) => {
            log::info!("packed transfers unavailable: {error}");
            false
        }
    }
}

fn failed(error: ExecError) -> FsError {
    match error {
        ExecError::TimedOut => FsError::CommandTimedOut,
        error => FsError::ArchiveFailed(error.to_string()),
    }
}

/// `members` (relative to the absolute folder `root`, in order) as one GNU
/// tar stream. Symlinks are followed, as a transfer copies them, and each
/// file is stored whole even when it is a hard link to another.
pub(super) async fn read(
    connection: &Connection,
    root: &str,
    members: &[String],
) -> FsResult<PackedRead> {
    if !root.starts_with('/') || root.contains('\0') || members.iter().any(|m| m.contains('\0')) {
        return Err(FsError::InvalidName);
    }
    let script = r#"
unset CDPATH TAR_OPTIONS
cd -P "$1" || exit 1
exec tar --null --no-recursion --dereference --hard-dereference --format=gnu -cf - -T -
"#;
    let command = format!(
        "sh -c {} sshastra-pack {}",
        shell_quote(script),
        shell_quote(root)
    );
    let mut stream = connection
        .open_exec_stream(&command, START_TIMEOUT)
        .await
        .map_err(failed)?;
    let mut list = Vec::new();
    for member in members {
        // A leading ./ keeps a name starting with - from being an option.
        list.extend_from_slice(b"./");
        list.extend_from_slice(member.as_bytes());
        list.push(0);
    }
    // tar reads the names as it goes, so they go in alongside the archive
    // coming out.
    let mut stdin = Stalling::new(stream.take_stdin());
    tokio::spawn(async move {
        if stdin.write_all(&list).await.is_ok() {
            let _ = stdin.shutdown().await;
        }
    });
    let stdout = stream.take_stdout();
    Ok(PackedRead {
        archive: Box::new(Stalling::new(Reading {
            stdout,
            _stream: stream,
        })),
    })
}

struct Reading {
    stdout: tokio::io::DuplexStream,
    _stream: ExecStream,
}

impl AsyncRead for Reading {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stdout).poll_read(cx, buf)
    }
}

/// Extracts an archive into a private folder next to `base` (an absolute
/// folder), taking what `keep` says from its headers, then moves each of
/// `roots` (paths relative to `base` whose parent exists and which do not)
/// into place, in order. Nothing is replaced.
pub(super) async fn write(
    connection: &Connection,
    base: &str,
    roots: &[String],
    keep: PackedKeep,
) -> FsResult<PackedWrite> {
    if !base.starts_with('/')
        || base.contains('\0')
        || roots.is_empty()
        || roots.iter().any(|r| r.is_empty() || r.contains('\0'))
    {
        return Err(FsError::InvalidName);
    }
    let script = r#"
unset CDPATH TAR_OPTIONS
cd -P "$1" || exit 1
keep=$2
shift 2
stage=$(command mktemp -d ./.sshastra-pack-XXXXXXXX) || exit 1
trap 'command rm -rf "$stage"' 0
trap 'exit 1' HUP INT TERM
case $keep in *t*) times= ;; *) times=-m ;; esac
case $keep in *p*) modes=-p ;; *) modes=--no-same-permissions ;; esac
(cd "$stage" && command tar -x $times $modes --no-same-owner -f -) || exit 1
case $keep in *p*)
    # Exact modes are for files: folders get the umask, as SFTP makes them.
    folders=$(printf '%o' $((0777 & ~0$(umask))))
    command find "$stage/." ! -name . -type d -exec chmod "$folders" {} + || exit 1
esac
moved=0
for root do
    if [ -e "$root" ] || [ -L "$root" ]; then
        echo "$moved"
        exit 80
    fi
    if ! command mv -- "$stage/$root" "$root"; then
        echo "$moved"
        exit 1
    fi
    moved=$((moved + 1))
done
echo "$moved"
"#;
    let flags = match (keep.times, keep.permissions) {
        (true, true) => "tp",
        (true, false) => "t",
        (false, true) => "p",
        (false, false) => "-",
    };
    let mut command = format!(
        "sh -c {} sshastra-pack {} {flags}",
        shell_quote(script),
        shell_quote(base)
    );
    for root in roots {
        command.push(' ');
        command.push_str(&shell_quote(&format!("./{root}")));
    }
    let mut stream = connection
        .open_exec_stream(&command, START_TIMEOUT)
        .await
        .map_err(failed)?;
    let archive: FileWriter = Box::new(Stalling::new(stream.take_stdin()));
    let mut stdout = stream.take_stdout();
    let published = Box::pin(async move {
        let finished = stream.finish(PUBLISH_TIMEOUT).await;
        let mut printed = String::new();
        let _ = stdout.read_to_string(&mut printed).await;
        let roots = printed
            .lines()
            .last()
            .and_then(|line| line.trim().parse().ok())
            .unwrap_or(0);
        let result = match finished {
            Ok(output) if output.status == 0 => Ok(()),
            Ok(output) => Err(FsError::ArchiveFailed(
                String::from_utf8_lossy(&output.stderr).trim().to_owned(),
            )),
            Err(error) => Err(failed(error)),
        };
        PackedPublished { roots, result }
    });
    Ok(PackedWrite { archive, published })
}

/// Fails a read or write that makes no progress for [`STALL_TIMEOUT`].
pub(super) struct Stalling<T> {
    inner: T,
    deadline: Pin<Box<Sleep>>,
    what: &'static str,
}

impl<T> Stalling<T> {
    fn new(inner: T) -> Self {
        Self::named(inner, "the archive")
    }

    /// Says `what` stopped moving when it does.
    pub(super) fn named(inner: T, what: &'static str) -> Self {
        Self {
            inner,
            deadline: Box::pin(sleep(STALL_TIMEOUT)),
            what,
        }
    }

    fn progressed(&mut self) {
        self.deadline.as_mut().reset(Instant::now() + STALL_TIMEOUT);
    }

    fn check(&mut self, cx: &mut Context<'_>) -> io::Result<()> {
        if self.deadline.as_mut().poll(cx).is_ready() {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                format!("{} stopped moving", self.what),
            ));
        }
        Ok(())
    }
}

impl<T: AsyncRead + Unpin> AsyncRead for Stalling<T> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = &mut *self;
        match Pin::new(&mut this.inner).poll_read(cx, buf) {
            Poll::Ready(result) => {
                this.progressed();
                Poll::Ready(result)
            }
            Poll::Pending => {
                this.check(cx)?;
                Poll::Pending
            }
        }
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for Stalling<T> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let this = &mut *self;
        match Pin::new(&mut this.inner).poll_write(cx, buf) {
            Poll::Ready(result) => {
                this.progressed();
                Poll::Ready(result)
            }
            Poll::Pending => {
                this.check(cx)?;
                Poll::Pending
            }
        }
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = &mut *self;
        match Pin::new(&mut this.inner).poll_flush(cx) {
            Poll::Ready(result) => Poll::Ready(result),
            Poll::Pending => {
                this.check(cx)?;
                Poll::Pending
            }
        }
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = &mut *self;
        let result = ready!(Pin::new(&mut this.inner).poll_shutdown(cx));
        Poll::Ready(result)
    }
}
