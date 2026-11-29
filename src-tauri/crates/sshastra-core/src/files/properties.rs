//! What the Properties dialog shows beyond a listing: owner and group
//! names, the free space of the file system holding a path, a file's
//! SHA-256, and a folder's size worked out by the Host.
//!
//! Names and free space come from SFTP extensions (`users-groups-by-id`,
//! `statvfs`); a server without them leaves them unknown, so the dialog
//! shows the numeric ids and "Unknown". The checksum and folder size run a
//! fixed command through [`Connection::exec`]; where that cannot answer
//! (no commands, a missing tool, a failure), they fall back to reading
//! through this computer ([`checksum_through`]) and walking the folder
//! ([`folder_size_by_walking`]), which also give the precise error.

use std::time::Duration;

use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;

use super::{FsError, FsResult, RemoteFs};
use crate::ssh::{shell_quote, Connection, ExecError, ExecLimits, ExecOutput};

/// The SFTP extension naming user and group ids (OpenSSH 9.1 and later).
pub(super) const USERS_GROUPS_BY_ID: &str = "users-groups-by-id@openssh.com";

/// The names of a file's owner and group, `None` where the Host does not
/// say (no such user, or a server that cannot tell).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerNames {
    pub user: Option<String>,
    pub group: Option<String>,
}

/// The size of the file system holding a path, in bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskSpace {
    pub total: u64,
    /// Free for the login user (the root reserve left out).
    pub available: u64,
}

impl DiskSpace {
    /// From `statvfs` counts, which are in fragments.
    pub fn from_blocks(fragment_size: u64, blocks: u64, blocks_available: u64) -> Self {
        Self {
            total: fragment_size.saturating_mul(blocks),
            available: fragment_size.saturating_mul(blocks_available),
        }
    }
}

/// Where a checksum was worked out.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ComputedBy {
    /// A command on the Host; no bytes came to this computer.
    Host,
    /// The file was read through this computer.
    ThisComputer,
}

/// A file's SHA-256, lowercase hex.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChecksum {
    pub sha256: String,
    pub computed_by: ComputedBy,
}

/// One name per id asked, `None` for an id the Host has no name for.
pub type Names = Vec<Option<String>>;

/// The request body of [`USERS_GROUPS_BY_ID`]: the ids, each list packed
/// as big-endian `u32`s inside one SSH string.
pub fn ids_request(uids: &[u32], gids: &[u32]) -> Vec<u8> {
    let mut body = Vec::new();
    for ids in [uids, gids] {
        body.extend_from_slice(&((ids.len() * 4) as u32).to_be_bytes());
        for id in ids {
            body.extend_from_slice(&id.to_be_bytes());
        }
    }
    body
}

/// The user names and group names of a [`USERS_GROUPS_BY_ID`] reply, one
/// per id asked, `None` for an id the Host has no name for. `None` for a
/// reply that is not of that shape.
pub fn names_reply(data: &[u8]) -> Option<(Names, Names)> {
    fn string<'a>(data: &mut &'a [u8]) -> Option<&'a [u8]> {
        let len = u32::from_be_bytes(data.get(..4)?.try_into().ok()?) as usize;
        let value = data.get(4..4 + len)?;
        *data = &data[4 + len..];
        Some(value)
    }
    fn names(mut blob: &[u8]) -> Option<Vec<Option<String>>> {
        let mut names = Vec::new();
        while !blob.is_empty() {
            let name = string(&mut blob)?;
            names.push((!name.is_empty()).then(|| String::from_utf8_lossy(name).into_owned()));
        }
        Some(names)
    }
    let mut data = data;
    let users = names(string(&mut data)?)?;
    let groups = names(string(&mut data)?)?;
    Some((users, groups))
}

/// What a command on the Host answered.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum HostAnswer {
    /// The text after the answer's marker.
    Value(String),
    /// The Host could not answer (no commands, a missing tool, a failure):
    /// work it out the other way, which also says precisely what failed.
    FallBack,
    /// Stop: the command ran out of time or the Connection is gone.
    Fail(FsError),
}

/// Reads `marker <value>` from the last line of a successful command.
pub(super) fn host_answer(
    result: Result<ExecOutput, ExecError>,
    closed: bool,
    marker: &str,
) -> HostAnswer {
    let output = match result {
        Ok(output) => output,
        Err(ExecError::TimedOut) => return HostAnswer::Fail(FsError::CommandTimedOut),
        Err(_) if closed => return HostAnswer::Fail(FsError::NotConnected),
        Err(_) => return HostAnswer::FallBack,
    };
    if output.status != 0 {
        return HostAnswer::FallBack;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    match stdout
        .lines()
        .last()
        .and_then(|line| line.strip_prefix(marker))
        .and_then(|rest| rest.strip_prefix(' '))
    {
        Some(value) => HostAnswer::Value(value.trim().to_owned()),
        None => HostAnswer::FallBack,
    }
}

/// Sums the sizes of the regular files under `$1` (a real folder, not a
/// link to one), never following links: what [`folder_size_by_walking`]
/// adds up. `ls -lnq` prints one line per file with its size fifth; a
/// failing `find` (an unreadable folder) prints a status other than 0.
const FOLDER_SIZE: &str = r#"export LC_ALL=C
for tool in find ls awk; do command -v $tool >/dev/null 2>&1 || exit 81; done
[ -d "$1" ] && ! [ -L "$1" ] || exit 82
{ find "$1" -type f -exec ls -lnq {} + 2>/dev/null; echo "sshastra-status $?"; } | awk '
$1 == "sshastra-status" { status = $2; next }
{ sum += $5 }
END { if (status != 0) exit 1; printf "sshastra-size %.0f\n", sum }'"#;

/// The SHA-256 of the regular file `$1`, read from standard input so no
/// tool rewrites its name.
const CHECKSUM: &str = r#"export LC_ALL=C
[ -f "$1" ] || exit 82
if command -v sha256sum >/dev/null 2>&1; then sum=$(sha256sum < "$1") || exit 1
elif command -v shasum >/dev/null 2>&1; then sum=$(shasum -a 256 < "$1") || exit 1
elif command -v sha256 >/dev/null 2>&1; then sum=$(sha256 -q < "$1") || exit 1
else exit 81
fi
echo "sshastra-sha256 ${sum%% *}""#;

/// Long enough for a large tree or file; cancelling stops it sooner.
const LIMITS: ExecLimits = ExecLimits::within(Duration::from_secs(30 * 60)).with_output_limit(4096);

async fn run(connection: &Connection, script: &str, path: &str, marker: &str) -> HostAnswer {
    if !path.starts_with('/') || path.contains('\0') {
        return HostAnswer::FallBack;
    }
    let command = format!(
        "sh -c {} sshastra {}",
        shell_quote(script),
        shell_quote(path)
    );
    let result = connection.exec(&command, LIMITS).await;
    host_answer(result, connection.is_closed(), marker)
}

/// The size of the folder `path` as the Host works it out; `None` when it
/// cannot, so the caller walks it instead.
pub(super) async fn folder_size_on_host(
    connection: &Connection,
    path: &str,
) -> FsResult<Option<u64>> {
    let path = trimmed(path);
    match run(connection, FOLDER_SIZE, path, "sshastra-size").await {
        HostAnswer::Value(value) => Ok(value.parse().ok()),
        HostAnswer::FallBack => Ok(None),
        HostAnswer::Fail(error) => Err(error),
    }
}

/// The SHA-256 of the file `path` as the Host works it out; `None` when it
/// cannot, so the caller reads it through this computer instead.
pub(super) async fn checksum_on_host(
    connection: &Connection,
    path: &str,
) -> FsResult<Option<String>> {
    match run(connection, CHECKSUM, path, "sshastra-sha256").await {
        HostAnswer::Value(value) if is_sha256(&value) => Ok(Some(value.to_ascii_lowercase())),
        HostAnswer::Value(_) | HostAnswer::FallBack => Ok(None),
        HostAnswer::Fail(error) => Err(error),
    }
}

/// The folder size, by the Host where it can, else by walking the folder.
pub(super) async fn folder_size(
    fs: &(impl RemoteFs + ?Sized),
    connection: &Connection,
    path: &str,
) -> FsResult<u64> {
    match folder_size_on_host(connection, path).await? {
        Some(bytes) => Ok(bytes),
        None => folder_size_by_walking(fs, path).await,
    }
}

/// The checksum, by the Host where it can, else read through this computer.
pub(super) async fn checksum(
    fs: &(impl RemoteFs + ?Sized),
    connection: &Connection,
    path: &str,
) -> FsResult<FileChecksum> {
    match checksum_on_host(connection, path).await? {
        Some(sha256) => Ok(FileChecksum {
            sha256,
            computed_by: ComputedBy::Host,
        }),
        None => checksum_through(fs, path).await,
    }
}

/// Sums the sizes of the regular files inside the folder `path` by listing
/// every folder under it, never following symlinks.
pub async fn folder_size_by_walking(fs: &(impl RemoteFs + ?Sized), path: &str) -> FsResult<u64> {
    super::sum_folder(fs, path).await
}

/// The SHA-256 of the file `path`, read through this computer.
pub async fn checksum_through(fs: &(impl RemoteFs + ?Sized), path: &str) -> FsResult<FileChecksum> {
    if fs.stat(path).await?.kind != super::FileKind::File {
        return Err(FsError::HostCommand(format!("{path}: not a regular file")));
    }
    let mut reader = fs.open_read(path).await?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0; 256 * 1024];
    loop {
        let read = reader
            .read(&mut buffer)
            .await
            .map_err(|e| FsError::Protocol(format!("{path}: {e}")))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(FileChecksum {
        sha256: hex(&hasher.finalize()),
        computed_by: ComputedBy::ThisComputer,
    })
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn trimmed(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        path
    } else {
        trimmed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn output(status: u32, stdout: &str) -> Result<ExecOutput, ExecError> {
        Ok(ExecOutput {
            stdout: stdout.as_bytes().to_vec(),
            stderr: Vec::new(),
            status,
        })
    }

    #[test]
    fn ids_go_as_two_packed_lists() {
        assert_eq!(
            ids_request(&[0, 1000], &[7]),
            [
                0, 0, 0, 8, 0, 0, 0, 0, 0, 0, 3, 232, //
                0, 0, 0, 4, 0, 0, 0, 7,
            ]
        );
    }

    #[test]
    fn a_names_reply_gives_one_name_per_id_and_none_for_unknown_ids() {
        let mut data = Vec::new();
        // users: "root", ""; groups: "staff"
        data.extend_from_slice(&[0, 0, 0, 12, 0, 0, 0, 4]);
        data.extend_from_slice(b"root");
        data.extend_from_slice(&[0, 0, 0, 0]);
        data.extend_from_slice(&[0, 0, 0, 9, 0, 0, 0, 5]);
        data.extend_from_slice(b"staff");
        assert_eq!(
            names_reply(&data),
            Some((vec![Some("root".into()), None], vec![Some("staff".into())]))
        );
        assert_eq!(names_reply(&[0, 0, 0, 9, 0]), None);
        assert_eq!(names_reply(&[]), None);
    }

    #[test]
    fn free_space_counts_fragments() {
        assert_eq!(
            DiskSpace::from_blocks(4096, 1000, 250),
            DiskSpace {
                total: 4_096_000,
                available: 1_024_000
            }
        );
    }

    #[test]
    fn only_a_successful_command_with_its_marker_answers() {
        assert_eq!(
            host_answer(
                output(0, "motd\nsshastra-size 123\n"),
                false,
                "sshastra-size"
            ),
            HostAnswer::Value("123".into())
        );
        // A missing tool, a failing find, a forced command printing
        // something else, or no commands at all: work it out the other way.
        for result in [
            output(81, ""),
            output(127, ""),
            output(1, "sshastra-size 5\n"),
            output(0, "This service allows sftp connections only.\n"),
            Err(ExecError::MissingExitStatus),
        ] {
            assert_eq!(
                host_answer(result, false, "sshastra-size"),
                HostAnswer::FallBack
            );
        }
        assert_eq!(
            host_answer(Err(ExecError::TimedOut), false, "sshastra-size"),
            HostAnswer::Fail(FsError::CommandTimedOut)
        );
        assert_eq!(
            host_answer(Err(ExecError::MissingExitStatus), true, "sshastra-size"),
            HostAnswer::Fail(FsError::NotConnected)
        );
    }

    #[test]
    fn a_checksum_is_sixty_four_hex_digits() {
        assert!(is_sha256(&"a".repeat(64)));
        assert!(!is_sha256(&"a".repeat(63)));
        assert!(!is_sha256(&"g".repeat(64)));
    }
}
