//! Limited file access: a Host's files without an SFTP subsystem. Browsing
//! runs `ls` in the C locale, contents move with the `scp` protocol, and
//! creating, renaming, deleting and permission changes are shell commands
//! with every argument quoted. Only used once the server refused the SFTP
//! subsystem ([`FsError::SftpUnavailable`]).
//!
//! It cannot continue a stopped transfer, search, or compress, and it
//! announces each file's size before its contents, so writers want the size
//! up front ([`RemoteFs::create_new_sized`]). `ls` may give times only to the
//! minute, which Remote edit's change check relies on.

mod ls;
mod scp;

use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{ready, Context, Poll};
use std::time::Duration;

use tokio::io::{AsyncWrite, AsyncWriteExt};

use self::ls::Dialect;
use self::scp::{Exchange, ScpError};
use super::{
    FileEntry, FileReader, FileStat, FileWriter, FsCapabilities, FsError, FsResult, KeptMetadata,
    RemoteFs, READ_FILE_LIMIT,
};
use crate::ssh::{shell_quote, BoxFuture, Connection, ExecError, ExecLimits, ExecOutput};

/// Every script starts here: messages and times the same on every Host,
/// and `cd` never searching elsewhere.
const PRELUDE: &str = "export LC_ALL=C TZ=UTC0; unset CDPATH\n";

/// Prints the names in `$1` as `<kind><link target><name>\0` records, an
/// empty record, then `G` or `P` for how `ls` prints times, then `ls -lanq`.
/// Kinds come from `test`, so a name is read exactly as the glob found it.
const LIST: &str = r#"[ -d "$1" ] || { if [ -e "$1" ] || [ -L "$1" ]; then echo "$1: Not a directory" >&2; else ls -d -- "$1" >/dev/null; fi; exit 1; }
cd -P -- "$1" 2>/dev/null || { echo "$1: Permission denied" >&2; exit 1; }
for f in .* *; do
  case $f in .|..) continue ;; esac
  if [ -L "$f" ]; then
    if [ -d "$f" ]; then t=d; elif [ -f "$f" ]; then t=f; elif [ -e "$f" ]; then t=o; else t=x; fi
    printf 'l%s%s\0' "$t" "$f"
  elif [ -d "$f" ]; then printf 'd-%s\0' "$f"
  elif [ -f "$f" ]; then printf 'f-%s\0' "$f"
  elif [ -e "$f" ]; then printf 'o-%s\0' "$f"
  fi
done
printf '\0'
if ls -d --time-style=+%s / >/dev/null 2>&1; then echo G; exec ls -lanq --time-style=+%s; fi
echo P; exec ls -lanq"#;

/// `ls` with the options in `$2` on `$1`, after the time marker.
const STAT: &str = r#"[ -e "$1" ] || [ -L "$1" ] || { ls -d -- "$1" >/dev/null; exit 1; }
if ls -d --time-style=+%s / >/dev/null 2>&1; then echo G; exec ls "$2" --time-style=+%s -- "$1"; fi
echo P; exec ls "$2" -- "$1""#;

/// `$1` with `.`, `..` and links resolved, on a line of its own.
const CANONICALIZE: &str = r#"if cd -P -- "$1" 2>/dev/null; then pwd -P; exit 0; fi
[ -e "$1" ] || [ -L "$1" ] || { ls -d -- "$1" >/dev/null; exit 1; }
case $1 in */*) d=${1%/*}; b=${1##*/}; [ -n "$d" ] || d=/ ;; *) d=.; b=$1 ;; esac
cd -P -- "$d" 2>/dev/null || { echo "$1: Permission denied" >&2; exit 1; }
if [ -L "$b" ] && r=$(readlink -f -- "$b" 2>/dev/null && echo x); then printf '%s' "${r%x}"; exit 0; fi
p=$(pwd -P && echo x); p=${p%?x}
case $p in /) printf '/%s\n' "$b" ;; *) printf '%s/%s\n' "$p" "$b" ;; esac"#;

const TAKEN: &str = r#"if [ -e "$1" ] || [ -L "$1" ]; then echo "$1: File exists" >&2; exit 1; fi"#;

const SCP: &str = r#"command -v scp >/dev/null 2>&1 || { echo "scp: not found" >&2; exit 127; }"#;

/// Listing a large directory: its names twice, about 100 bytes each.
const LIST_LIMITS: ExecLimits =
    ExecLimits::within(Duration::from_secs(60)).with_output_limit(64 * 1024 * 1024);
const LIMITS: ExecLimits = ExecLimits::within(Duration::from_secs(30)).with_output_limit(1 << 20);
/// Getting `scp` started.
const START_TIMEOUT: Duration = Duration::from_secs(30);

/// A Host's files over shell commands and `scp` on its Connection, which it
/// keeps open while it lives.
pub struct LimitedFs {
    connection: Arc<Connection>,
}

impl LimitedFs {
    pub(crate) fn new(connection: Arc<Connection>) -> Self {
        Self { connection }
    }

    /// `script` run by `/bin/sh` whatever the login shell, with `args` as
    /// `$1`, `$2`, ...
    fn command(script: &str, args: &[&str]) -> String {
        let mut command = format!(
            "exec /bin/sh -c {} sshastra",
            shell_quote(&format!("{PRELUDE}{script}"))
        );
        for arg in args {
            command.push(' ');
            command.push_str(&shell_quote(arg));
        }
        command
    }

    async fn run(&self, script: &str, args: &[&str], limits: ExecLimits) -> FsResult<ExecOutput> {
        self.connection
            .exec(&Self::command(script, args), limits)
            .await
            .map_err(|error| self.exec_error(error))
    }

    /// Runs `script`, which must succeed; a failure names `path`.
    async fn ok(
        &self,
        tool: &'static str,
        script: &str,
        args: &[&str],
        path: &str,
    ) -> FsResult<()> {
        let output = self.run(script, args, LIMITS).await?;
        if output.status == 0 {
            return Ok(());
        }
        Err(failure(&output, tool, path))
    }

    fn exec_error(&self, error: ExecError) -> FsError {
        match error {
            ExecError::TimedOut => FsError::CommandTimedOut,
            _ if self.connection.is_closed() => FsError::NotConnected,
            ExecError::Ssh(error) => self.connection.sftp_channel_error(error),
            error => FsError::HostCommand(error.to_string()),
        }
    }

    async fn ls_stat(&self, path: &str, follow: bool) -> FsResult<FileStat> {
        let options = if follow { "-ldnqL" } else { "-ldnq" };
        let output = self.run(STAT, &[path, options], LIMITS).await?;
        if output.status != 0 {
            return Err(failure(&output, "ls", path));
        }
        let (dialect, rest) = dialect(&output.stdout).ok_or_else(|| unreadable(path))?;
        let line = rest.split(|&b| b == b'\n').next().unwrap_or_default();
        ls::parse_line(line, dialect, now())
            .map(|line| line.stat())
            .ok_or_else(|| unreadable(path))
    }

    async fn scp(&self, script: &str, args: &[&str]) -> FsResult<Exchange> {
        let stream = self
            .connection
            .open_exec_stream(&Self::command(script, args), START_TIMEOUT)
            .await
            .map_err(|error| self.exec_error(error))?;
        Ok(Exchange::of(stream))
    }

    fn scp_error(&self, error: ScpError, path: &str) -> FsError {
        match error {
            ScpError::Refused(text) => classify(&text, path),
            ScpError::Ended(Ok(output)) => failure(&output, "scp", path),
            ScpError::Ended(Err(error)) => self.exec_error(error),
            ScpError::Io(_) if self.connection.is_closed() => FsError::NotConnected,
            ScpError::Io(error) => FsError::HostCommand(format!("{path}: {error}")),
        }
    }

    /// Sends exactly `size` bytes to `scp -t` run after `prepare`.
    async fn upload(&self, prepare: &str, args: &[&str], size: u64) -> FsResult<FileWriter> {
        let path = args[0];
        let script = format!("{SCP}\n{prepare}\nexec scp -t -- \"$1\"");
        let exchange = self.scp(&script, args).await?;
        let writer = scp::upload(exchange, size)
            .await
            .map_err(|error| self.scp_error(error, path))?;
        Ok(Box::new(writer))
    }

    async fn create_sized(&self, path: &str, private: bool, size: u64) -> FsResult<FileWriter> {
        let prepare = format!("{TAKEN}\n[ -z \"$2\" ] || umask 077\nset -C; : > \"$1\" || exit 1");
        let private = if private { "private" } else { "" };
        self.upload(&prepare, &[path, private], size).await
    }

    async fn write_sized(&self, path: &str, size: u64) -> FsResult<FileWriter> {
        let prepare = r#"if [ -d "$1" ]; then echo "$1: Is a directory" >&2; exit 1; fi"#;
        self.upload(prepare, &[path], size).await
    }
}

impl RemoteFs for LimitedFs {
    fn capabilities(&self) -> FsCapabilities {
        FsCapabilities {
            rename: true,
            permissions: true,
            environment: true,
            symlink: true,
            limited: true,
            ..FsCapabilities::default()
        }
    }

    fn transfer_namespace(&self) -> Option<&str> {
        Some(self.connection.file_namespace())
    }

    fn transfer_connection_lost(&self, _error: &io::Error) -> bool {
        self.connection.is_closed()
    }

    fn home(&self) -> BoxFuture<'_, FsResult<String>> {
        Box::pin(async move {
            let output = self.run("pwd -P", &[], LIMITS).await?;
            if output.status != 0 {
                return Err(failure(&output, "pwd", "~"));
            }
            one_line(output.stdout).ok_or_else(|| unreadable("~"))
        })
    }

    fn canonicalize<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<String>> {
        Box::pin(async move {
            let output = self.run(CANONICALIZE, &[path], LIMITS).await?;
            if output.status != 0 {
                return Err(failure(&output, "ls", path));
            }
            one_line(output.stdout).ok_or_else(|| unreadable(path))
        })
    }

    fn list_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<Vec<FileEntry>>> {
        Box::pin(async move {
            let output = self.run(LIST, &[path], LIST_LIMITS).await?;
            // `ls` may fail on one entry and still list the rest.
            let Some((found, rest)) = ls::parse_names(&output.stdout) else {
                return Err(if output.status == 0 {
                    unreadable(path)
                } else {
                    failure(&output, "ls", path)
                });
            };
            let (dialect, rest) = dialect(rest).ok_or_else(|| failure(&output, "ls", path))?;
            Ok(ls::entries(found, rest, dialect, now()))
        })
    }

    fn stat<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileStat>> {
        Box::pin(self.ls_stat(path, true))
    }

    fn lstat<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileStat>> {
        Box::pin(self.ls_stat(path, false))
    }

    fn create_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            self.ok("mkdir", r#"exec mkdir -- "$1""#, &[path], path)
                .await
        })
    }

    fn create_empty_file<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        let script = format!("{TAKEN}\nset -C; : > \"$1\"");
        Box::pin(async move { self.ok("sh", &script, &[path], path).await })
    }

    fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            // `mv` would move into a folder at `to`, or replace a file there.
            let script = r#"if [ -e "$2" ] || [ -L "$2" ]; then echo "$2: File exists" >&2; exit 1; fi
exec mv -- "$1" "$2""#;
            match self.ok("mv", script, &[from, to], from).await {
                Err(FsError::AlreadyExists(_)) => Err(FsError::AlreadyExists(to.to_owned())),
                result => result,
            }
        })
    }

    fn copy_on_host<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(super::host_copy::copy_with_commands(
            &self.connection,
            from,
            to,
        ))
    }

    fn folder_size<'a>(
        &'a self,
        path: &'a str,
        cancelled: tokio::sync::oneshot::Receiver<()>,
    ) -> BoxFuture<'a, FsResult<Option<u64>>> {
        Box::pin(super::cancellable_scan(
            cancelled,
            super::properties::folder_size(self, &self.connection, path),
        ))
    }

    fn checksum<'a>(
        &'a self,
        path: &'a str,
        cancelled: tokio::sync::oneshot::Receiver<()>,
    ) -> BoxFuture<'a, FsResult<Option<super::FileChecksum>>> {
        Box::pin(super::cancellable_scan(
            cancelled,
            super::properties::checksum(self, &self.connection, path),
        ))
    }

    fn read_link<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<String>> {
        Box::pin(async move {
            let output = self
                .run(r#"exec readlink -- "$1""#, &[path], LIMITS)
                .await?;
            if output.status != 0 {
                return Err(failure(&output, "readlink", path));
            }
            one_line(output.stdout).ok_or_else(|| unreadable(path))
        })
    }

    fn create_symlink<'a>(&'a self, target: &'a str, link: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            // `ln -s` would make the link inside a folder at `link`.
            let script = r#"if [ -e "$2" ] || [ -L "$2" ]; then echo "$2: File exists" >&2; exit 1; fi
exec ln -s -- "$1" "$2""#;
            self.ok("ln", script, &[target, link], link).await
        })
    }

    fn publish_transfer<'a>(
        &'a self,
        from: &'a str,
        to: &'a str,
        overwrite: bool,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            if !overwrite {
                return self.rename(from, to).await;
            }
            // One rename replaces the file, never a folder there.
            let script = r#"if [ -d "$2" ] && ! [ -L "$2" ]; then echo "$2: Is a directory" >&2; exit 1; fi
exec mv -f -- "$1" "$2""#;
            self.ok("mv", script, &[from, to], to).await
        })
    }

    fn publish_atomic<'a>(
        &'a self,
        from: &'a str,
        to: &'a str,
        overwrite: bool,
        authorized: &'a (dyn Fn() -> bool + Sync),
    ) -> BoxFuture<'a, FsResult<bool>> {
        Box::pin(async move {
            if !authorized() {
                return Ok(false);
            }
            // `mv -f` is one rename(2), which replaces atomically.
            self.publish_transfer(from, to, overwrite)
                .await
                .map(|()| true)
        })
    }

    fn environment_variable<'a>(
        &'a self,
        name: &'a str,
    ) -> BoxFuture<'a, FsResult<Option<String>>> {
        Box::pin(super::environment::variable(&self.connection, name))
    }

    fn remove_file<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            self.ok("rm", r#"exec rm -- "$1" </dev/null"#, &[path], path)
                .await
        })
    }

    fn remove_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            self.ok("rmdir", r#"exec rmdir -- "$1""#, &[path], path)
                .await
        })
    }

    fn set_permissions<'a>(&'a self, path: &'a str, mode: u32) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            let mode = octal_mode(mode);
            self.ok("chmod", r#"exec chmod -- "$2" "$1""#, &[path, &mode], path)
                .await
        })
    }

    fn set_metadata<'a>(
        &'a self,
        path: &'a str,
        change: KeptMetadata,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            let time = match change.modified {
                Some(seconds) => touch_stamp(seconds).ok_or_else(|| {
                    FsError::HostCommand(format!("{path}: no such modification time"))
                })?,
                None => String::new(),
            };
            let mode = change.permissions.map(octal_mode).unwrap_or_default();
            let script = r#"[ -z "$2" ] || touch -m -t "$2" -- "$1" || exit 1
[ -z "$3" ] || exec chmod -- "$3" "$1""#;
            self.ok("touch", script, &[path, &time, &mode], path).await
        })
    }

    fn set_ownership<'a>(
        &'a self,
        path: &'a str,
        uid: Option<u32>,
        gid: Option<u32>,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            let (tool, owner) = match (uid, gid) {
                (Some(uid), Some(gid)) => ("chown", format!("{uid}:{gid}")),
                (Some(uid), None) => ("chown", uid.to_string()),
                (None, Some(gid)) => ("chgrp", gid.to_string()),
                (None, None) => return Ok(()),
            };
            let script = format!("exec {tool} -- \"$2\" \"$1\"");
            self.ok(tool, &script, &[path, &owner], path).await
        })
    }

    fn open_read_at<'a>(
        &'a self,
        path: &'a str,
        offset: u64,
    ) -> BoxFuture<'a, FsResult<FileReader>> {
        Box::pin(async move {
            if offset != 0 {
                return Err(from_the_start(path));
            }
            let exchange = self
                .scp(&format!("{SCP}\nexec scp -f -- \"$1\""), &[path])
                .await?;
            let (_, reader) = scp::download(exchange)
                .await
                .map_err(|error| self.scp_error(error, path))?;
            Ok(Box::new(reader) as FileReader)
        })
    }

    fn open_write_at<'a>(
        &'a self,
        path: &'a str,
        _offset: u64,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(async move { Err(from_the_start(path)) })
    }

    fn create_write<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(async move {
            let fs = Arc::new(Self::new(self.connection.clone()));
            let path = path.to_owned();
            Ok(Buffered::writer(move |size| {
                Box::pin(async move { fs.write_sized(&path, size).await })
            }))
        })
    }

    fn create_write_sized<'a>(
        &'a self,
        path: &'a str,
        size: u64,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(self.write_sized(path, size))
    }

    fn create_new<'a>(
        &'a self,
        path: &'a str,
        private: bool,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(async move {
            // Taken now, as an exclusive create must be; filled once the
            // size is known.
            let script = format!("{TAKEN}\n[ -z \"$2\" ] || umask 077\nset -C; : > \"$1\"");
            let private_arg = if private { "private" } else { "" };
            self.ok("sh", &script, &[path, private_arg], path).await?;
            let fs = Arc::new(Self::new(self.connection.clone()));
            let path = path.to_owned();
            Ok(Buffered::writer(move |size| {
                Box::pin(async move { fs.write_sized(&path, size).await })
            }))
        })
    }

    fn create_new_sized<'a>(
        &'a self,
        path: &'a str,
        private: bool,
        size: u64,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(self.create_sized(path, private, size))
    }

    fn write_file<'a>(&'a self, path: &'a str, data: &'a [u8]) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            let mut writer = self.write_sized(path, data.len() as u64).await?;
            let sent = async {
                writer.write_all(data).await?;
                writer.shutdown().await
            }
            .await;
            sent.map_err(|error| match classify(&error.to_string(), path) {
                FsError::HostCommand(_) if self.connection.is_closed() => FsError::NotConnected,
                error => error,
            })
        })
    }
}

/// Why a command failed: the message of its last line of error output,
/// about `path`. A missing program is [`FsError::ToolMissing`].
fn failure(output: &ExecOutput, tool: &'static str, path: &str) -> FsError {
    let stderr = String::from_utf8_lossy(&output.stderr);
    if output.status == 127 && stderr.contains("not found") {
        let missing = if stderr.contains("scp") { "scp" } else { tool };
        return FsError::ToolMissing(missing);
    }
    match stderr.trim() {
        "" => FsError::HostCommand(format!("{tool} (exit status {})", output.status)),
        text => classify(text, path),
    }
}

/// The error a message ends with, as the C library words it.
pub(super) fn classify(text: &str, path: &str) -> FsError {
    let last = text.trim().lines().last().unwrap_or_default().trim_end();
    let path = path.to_owned();
    if last.ends_with("No such file or directory") {
        FsError::NotFound(path)
    } else if last.ends_with("Permission denied") || last.ends_with("Operation not permitted") {
        FsError::PermissionDenied(path)
    } else if last.ends_with("Not a directory") {
        FsError::NotADirectory(path)
    } else if last.ends_with("File exists") {
        FsError::AlreadyExists(path)
    } else {
        FsError::HostCommand(last.to_owned())
    }
}

fn unreadable(path: &str) -> FsError {
    FsError::HostCommand(format!("{path}: could not read what ls printed"))
}

fn from_the_start(path: &str) -> FsError {
    FsError::HostCommand(format!(
        "{path}: Limited file access copies files from the start only"
    ))
}

/// The time marker and what follows it.
fn dialect(output: &[u8]) -> Option<(Dialect, &[u8])> {
    let end = output.iter().position(|&b| b == b'\n')?;
    Some((Dialect::from_marker(&output[..end])?, &output[end + 1..]))
}

/// The output without the one line break that ends it.
fn one_line(mut output: Vec<u8>) -> Option<String> {
    if output.pop() != Some(b'\n') || output.is_empty() {
        return None;
    }
    String::from_utf8(output).ok()
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

/// A mode `chmod` sets exactly: the leading zero makes GNU `chmod` clear a
/// folder's set-group-ID bit too.
fn octal_mode(mode: u32) -> String {
    format!("0{:04o}", mode & 0o7777)
}

/// `touch -t`'s `CCYYMMDDhhmm.SS`, in UTC as the prelude sets.
fn touch_stamp(seconds: u64) -> Option<String> {
    let time = chrono::DateTime::from_timestamp(i64::try_from(seconds).ok()?, 0)?;
    Some(time.format("%Y%m%d%H%M.%S").to_string())
}

type Open = Box<dyn FnOnce(u64) -> BoxFuture<'static, FsResult<FileWriter>> + Send>;

/// A file whose size nobody said: held in memory (up to
/// [`READ_FILE_LIMIT`]) and sent when it is shut down.
struct Buffered {
    data: Vec<u8>,
    open: Option<Open>,
    sending: Option<BoxFuture<'static, io::Result<()>>>,
}

impl Buffered {
    fn writer(
        open: impl FnOnce(u64) -> BoxFuture<'static, FsResult<FileWriter>> + Send + 'static,
    ) -> FileWriter {
        Box::new(Self {
            data: Vec::new(),
            open: Some(Box::new(open)),
            sending: None,
        })
    }
}

impl AsyncWrite for Buffered {
    fn poll_write(
        mut self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        if self.open.is_none() || (self.data.len() + buf.len()) as u64 > READ_FILE_LIMIT {
            return Poll::Ready(Err(io::Error::other(
                "Limited file access needs the size of a file this large before it starts",
            )));
        }
        self.data.extend_from_slice(buf);
        Poll::Ready(Ok(buf.len()))
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = &mut *self;
        if this.sending.is_none() {
            let Some(open) = this.open.take() else {
                return Poll::Ready(Err(io::Error::other("already sent")));
            };
            let data = std::mem::take(&mut this.data);
            this.sending = Some(Box::pin(async move {
                let mut writer = open(data.len() as u64).await.map_err(io::Error::other)?;
                writer.write_all(&data).await?;
                writer.shutdown().await
            }));
        }
        let sending = this.sending.as_mut().expect("set above");
        Poll::Ready(ready!(sending.as_mut().poll(cx)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn output(status: u32, stderr: &str) -> ExecOutput {
        ExecOutput {
            stdout: Vec::new(),
            stderr: stderr.as_bytes().to_vec(),
            status,
        }
    }

    #[test]
    fn failures_are_read_from_the_end_of_the_message() {
        let p = "/x";
        for (stderr, expected) in [
            (
                "ls: cannot access '/x': No such file or directory",
                FsError::NotFound(p.into()),
            ),
            (
                "mv: cannot move '/x' to '/y': Permission denied",
                FsError::PermissionDenied(p.into()),
            ),
            (
                "chmod: changing permissions of '/x': Operation not permitted",
                FsError::PermissionDenied(p.into()),
            ),
            (
                "sh: 1: cannot create /x: File exists",
                FsError::AlreadyExists(p.into()),
            ),
            ("/x: Not a directory", FsError::NotADirectory(p.into())),
            // A name holding an error's words does not decide it.
            (
                "rmdir: failed to remove 'No such file or directory': Directory not empty",
                FsError::HostCommand(
                    "rmdir: failed to remove 'No such file or directory': Directory not empty"
                        .into(),
                ),
            ),
        ] {
            assert_eq!(failure(&output(1, stderr), "ls", p), expected, "{stderr}");
        }
        assert_eq!(
            failure(&output(127, "scp: not found\n"), "sh", p),
            FsError::ToolMissing("scp")
        );
        assert_eq!(
            failure(&output(127, "sh: 1: exec: mkdir: not found\n"), "mkdir", p),
            FsError::ToolMissing("mkdir")
        );
    }

    #[test]
    fn modes_and_times_are_written_for_chmod_and_touch() {
        assert_eq!(octal_mode(0o755), "00755");
        assert_eq!(octal_mode(0o1777), "01777");
        assert_eq!(octal_mode(0o100_644), "00644");
        assert_eq!(
            touch_stamp(1_704_164_645).as_deref(),
            Some("202401020304.05")
        );
    }

    #[test]
    fn every_argument_is_one_quoted_word_after_the_script() {
        let command = LimitedFs::command("exec rm -- \"$1\"", &["it's a\nname", "-x"]);
        assert!(command.starts_with("exec /bin/sh -c '"));
        assert!(command.ends_with(" sshastra 'it'\\''s a\nname' '-x'"));
    }

    #[test]
    fn one_line_strips_exactly_one_line_break() {
        assert_eq!(one_line(b"/a\n\n".to_vec()).as_deref(), Some("/a\n"));
        assert_eq!(one_line(b"/a".to_vec()), None);
    }
}
