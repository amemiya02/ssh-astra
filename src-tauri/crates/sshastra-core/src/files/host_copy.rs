//! Copying an entry to another place on the same Host: by the Host itself
//! (`cp` through [`Connection::exec`]) where the file system can, else
//! through this computer over the file system's own reads and writes.
//! Neither ever replaces an existing destination.

use std::time::Duration;

use serde::Serialize;
use tokio::io::AsyncWriteExt;

use super::{join, remove_tree, FileKind, FsError, FsResult, KeptMetadata, RemoteFs};
use crate::ssh::{shell_quote, BoxFuture, Connection, ExecError, ExecLimits};

/// Long enough for a large folder, short enough that a frozen server cannot
/// leave the copy running forever.
const COPY_LIMITS: ExecLimits = ExecLimits::within(Duration::from_secs(30 * 60));

/// Exit statuses of [`SCRIPT`]; tool failures are normalized to 1.
const TAKEN: u32 = 80;
const MISSING_TOOL: u32 = 81;
/// The script's last line, so a Connection that runs something else in
/// place of commands (e.g. a forced SFTP server) is not taken for a copy.
const DONE: &str = "sshastra-copied";

/// `$1` the source, `$2` the destination's folder, `$3` its name; all
/// absolute or `./`-prefixed, so none reads as an option. The copy is made
/// in a private folder beside the destination, then moved into place:
/// a regular file with `link`, which never replaces anything, anything
/// else with `mv` after checking that the name is free. `mv` would put it
/// inside a folder (or a link to one) made at the name in between, so the
/// moved entry's inode is checked at the name afterwards; a copy that
/// went inside is moved back out and reported as taken.
const SCRIPT: &str = r#"
unset CDPATH
set -f
for tool in cp ls mktemp mv rm; do
    command -v $tool >/dev/null 2>&1 || exit 81
done
source=$1
cd -P "$2" || exit 1
name=./$3
occupied() { [ -e "$1" ] || [ -L "$1" ]; }
if ! occupied "$source"; then
    echo "$source: No such file or directory" >&2
    exit 1
fi
occupied "$name" && exit 80
stage=$(command mktemp -d ./.sshastra-copy-XXXXXXXX) || exit 1
trap 'command rm -rf "$stage"' 0
trap 'exit 1' HUP INT TERM
command cp -RPp "$source" "$stage/copy" || exit 1
if [ -f "$stage/copy" ] && ! [ -L "$stage/copy" ] && command -v link >/dev/null 2>&1; then
    if ! command link "$stage/copy" "$name"; then
        occupied "$name" && exit 80
        exit 1
    fi
else
    occupied "$name" && exit 80
    set -- $(command ls -di "$stage/copy") && staged=$1
    command mv "$stage/copy" "$name" || exit 1
    set -- $(command ls -di "$name") && placed=$1
    if [ "$staged" != "$placed" ]; then
        command mv "$name/copy" "$stage/copy" 2>/dev/null
        exit 80
    fi
fi
echo sshastra-copied
"#;

/// How [`copy_entry`] copied.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CopyRoute {
    /// The Host copied it itself; nothing passed through this computer.
    Host,
    /// The file system could not copy on the Host, so the bytes were read
    /// and written again through this computer.
    ThroughThisComputer,
}

/// Copies the file, folder or symlink `from` to `to` (both absolute) on the
/// same Host, keeping modes and times. The Host copies it when the file
/// system can ([`RemoteFs::copy_on_host`]); otherwise it goes through this
/// computer ([`copy_through`]). Never replaces an existing `to`.
pub async fn copy_entry(fs: &dyn RemoteFs, from: &str, to: &str) -> FsResult<CopyRoute> {
    check_paths(from, to)?;
    fs.lstat(from).await?;
    check_resolved(fs, from, to).await?;
    if fs.lstat(to).await.is_ok() {
        return Err(FsError::AlreadyExists(to.to_owned()));
    }
    match fs.copy_on_host(from, to).await {
        Ok(()) => Ok(CopyRoute::Host),
        Err(FsError::CopyUnavailable) => {
            copy_through(fs, from, to).await?;
            Ok(CopyRoute::ThroughThisComputer)
        }
        Err(error) => Err(error),
    }
}

/// Copies `from` to `to` through this computer: into a private name beside
/// `to`, which is then renamed into place (never over anything). Files keep
/// their mode and time, folders their mode, symlinks their target; sockets
/// and devices are left out. A failure deletes the partial copy.
pub async fn copy_through(fs: &dyn RemoteFs, from: &str, to: &str) -> FsResult<()> {
    check_paths(from, to)?;
    check_resolved(fs, from, to).await?;
    let (parent, _) = split(to)?;
    let stage_name = format!(".sshastra-copy-{}", uuid::Uuid::new_v4().simple());
    let stage = join(parent, &stage_name);
    let result = async {
        copy_tree(fs, from, &stage, &stage_name).await?;
        fs.rename(&stage, to).await
    }
    .await;
    if result.is_err() && fs.lstat(&stage).await.is_ok() {
        if let Err(error) = remove_tree(fs, &stage).await {
            log::warn!("a partial copy was left behind: {}", error.log_kind());
        }
    }
    result
}

/// `skip` is the stage's own name: never copied, should the walk reach it.
fn copy_tree<'a>(
    fs: &'a dyn RemoteFs,
    from: &'a str,
    to: &'a str,
    skip: &'a str,
) -> BoxFuture<'a, FsResult<()>> {
    Box::pin(async move {
        let stat = fs.lstat(from).await?;
        let kept = KeptMetadata {
            modified: stat.modified,
            permissions: stat.permissions,
        };
        match stat.kind {
            FileKind::Symlink => {
                let target = fs.read_link(from).await?;
                fs.create_symlink(&target, to).await
            }
            FileKind::Dir => {
                fs.create_dir(to).await?;
                for entry in fs.list_dir_no_follow(from).await? {
                    if entry.name == skip {
                        continue;
                    }
                    copy_tree(fs, &join(from, &entry.name), &join(to, &entry.name), skip).await?;
                }
                // Last, so a folder without write permission is filled first.
                keep(fs, to, kept).await
            }
            FileKind::File => {
                let mut reader = fs.open_read(from).await?;
                let mut writer = fs.create_new_sized(to, true, stat.size).await?;
                let io = |e: std::io::Error| FsError::Protocol(format!("{to}: {e}"));
                tokio::io::copy(&mut reader, &mut writer)
                    .await
                    .map_err(io)?;
                writer.shutdown().await.map_err(io)?;
                keep(fs, to, kept).await
            }
            FileKind::Other => Ok(()),
        }
    })
}

async fn keep(fs: &dyn RemoteFs, path: &str, kept: KeptMetadata) -> FsResult<()> {
    match fs.set_metadata(path, kept).await {
        Ok(()) => Ok(()),
        Err(_) => match kept.permissions {
            Some(mode) => fs.set_permissions(path, mode).await,
            None => Ok(()),
        },
    }
}

/// Copies with `cp` on the Host. [`FsError::CopyUnavailable`] when the
/// Connection runs no commands or the Host lacks a tool.
pub(super) async fn copy_with_commands(
    connection: &Connection,
    from: &str,
    to: &str,
) -> FsResult<()> {
    check_paths(from, to)?;
    let (parent, name) = split(to)?;
    let mut command = format!("sh -c {} sshastra-copy", shell_quote(SCRIPT));
    for arg in [from, parent, name] {
        command.push(' ');
        command.push_str(&shell_quote(arg));
    }
    let output = match connection.exec(&command, COPY_LIMITS).await {
        Ok(output) => output,
        Err(ExecError::TimedOut) => return Err(FsError::CommandTimedOut),
        Err(_) if connection.is_closed() => return Err(FsError::NotConnected),
        Err(error) => {
            log::info!("copying on the Host is unavailable: {error}");
            return Err(FsError::CopyUnavailable);
        }
    };
    match output.status {
        0 if String::from_utf8_lossy(&output.stdout).lines().last() == Some(DONE) => Ok(()),
        0 => Err(FsError::CopyUnavailable),
        TAKEN => Err(FsError::AlreadyExists(to.to_owned())),
        MISSING_TOOL | 127 => Err(FsError::CopyUnavailable),
        status => {
            let stderr = String::from_utf8_lossy(&output.stderr);
            match stderr.trim() {
                "" => Err(FsError::HostCommand(format!("cp (exit status {status})"))),
                text if text.lines().last().is_some_and(|l| l.contains(from)) => {
                    Err(super::limited::classify(text, from))
                }
                text => Err(super::limited::classify(text, to)),
            }
        }
    }
}

/// Both paths absolute and different, and `to` not inside `from`.
fn check_paths(from: &str, to: &str) -> FsResult<()> {
    let absolute = |path: &str| path.starts_with('/') && !path.contains('\0');
    if !absolute(from) || !absolute(to) {
        return Err(FsError::InvalidName);
    }
    let from = from.trim_end_matches('/');
    if from.is_empty() || to == from || to.starts_with(&format!("{from}/")) {
        return Err(FsError::CopyIntoItself(to.to_owned()));
    }
    Ok(())
}

/// [`check_paths`] on the paths as the Host resolves them (`..` and links in
/// their folders), so a link to `from` does not hide a copy into itself. The
/// entries themselves are not followed: a link is copied as a link.
async fn check_resolved(fs: &dyn RemoteFs, from: &str, to: &str) -> FsResult<()> {
    let resolve = |path: &str| {
        let path = path.to_owned();
        async move {
            let (parent, name) = split(&path)?;
            Ok::<_, FsError>(join(&fs.canonicalize(parent).await?, name))
        }
    };
    let from = resolve(from).await?;
    let to = resolve(to).await?;
    check_paths(&from, &to).map_err(|error| match error {
        FsError::CopyIntoItself(_) => FsError::CopyIntoItself(to.clone()),
        error => error,
    })
}

/// The folder and the name of an absolute path.
fn split(path: &str) -> FsResult<(&str, &str)> {
    let (parent, name) = path.rsplit_once('/').ok_or(FsError::InvalidName)?;
    if matches!(name, "" | "." | "..") {
        return Err(FsError::InvalidName);
    }
    Ok((if parent.is_empty() { "/" } else { parent }, name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_is_never_copied_into_itself() {
        assert_eq!(
            check_paths("/a/b", "/a/b/c"),
            Err(FsError::CopyIntoItself("/a/b/c".into()))
        );
        assert_eq!(
            check_paths("/a/b", "/a/b"),
            Err(FsError::CopyIntoItself("/a/b".into()))
        );
        assert_eq!(check_paths("/a/b", "/a/bc"), Ok(()));
        assert_eq!(check_paths("a/b", "/a/c"), Err(FsError::InvalidName));
    }

    #[test]
    fn the_destination_splits_into_its_folder_and_name() {
        assert_eq!(split("/x"), Ok(("/", "x")));
        assert_eq!(split("/a/b"), Ok(("/a", "b")));
        assert_eq!(split("/a/.."), Err(FsError::InvalidName));
    }
}
