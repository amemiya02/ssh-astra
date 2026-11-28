//! What SSH Astra keeps on a Host for Durable Terminals, and managing it
//! (ADR 0004): listing the Durable Terminals that run there, ending one,
//! and clearing `~/.sshastra` altogether.
//!
//! Looking runs nothing of the helper's: a shell command lists the files,
//! and each socket is asked with a `peek` `HELLO`, which takes nothing over.
//! Only where the server refuses `direct-streamlocal` channels does reaching
//! a socket need the (checked) helper's `attach` mode.

use std::time::Duration;

use futures_util::future::join_all;
use russh::ChannelMsg;
use serde::Serialize;
use sshastra_terminal_helper::protocol::{ClientFrame, HelperFrame, Mode, Size};

use super::install::{failed, first_line, COMMAND_TIMEOUT};
use super::shell::{hello, open_channel, AttachError};
use super::{DurableId, DurableUnavailable};
use crate::ssh::{Connection, ExecLimits};

/// How long ending one Durable Terminal waits for its helper to finish. The
/// helper kills a shell that ignores the hang-up after 5 s.
const END_TIMEOUT: Duration = Duration::from_secs(7);
/// Clearing gives the running Durable Terminals this long, all together, to
/// end before their files go. One that missed it ends within a minute,
/// once it sees its socket gone.
const CLEAR_TIMEOUT: Duration = Duration::from_secs(3);
/// The longest answer the listing command may give.
const SURVEY_LIMIT: usize = 64 * 1024;

/// Lists `~/.sshastra` on the Host: `home <path>`, then `file <size>
/// <path>` for each file (relative to `~/.sshastra`) and `socket <name>`
/// for each socket in `run/`.
const SURVEY: &str = r#"d="$HOME/.sshastra"; printf 'home %s\n' "$HOME"; [ -d "$d" ] || exit 0
for f in "$d"/* "$d"/bin/* "$d"/run/*; do
  case "$f" in "$d"/run/*.sock) if [ -S "$f" ]; then n=${f##*/}; printf 'socket %s\n' "${n%.sock}"; continue; fi ;; esac
  if [ -f "$f" ]; then printf 'file %s %s\n' "$(wc -c < "$f" 2>/dev/null | tr -d ' ')" "${f#"$d"/}"; fi
done; exit 0"#;

/// A Durable Terminal running on a Host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningDurable {
    pub id: DurableId,
    /// Its shell's process id on the Host.
    pub pid: u32,
    /// When its shell started, in Unix milliseconds.
    pub started_at: u64,
    /// A client (a tab in this or another app) is attached to it.
    pub attached: bool,
}

/// One file SSH Astra placed on a Host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostFile {
    /// Relative to [`HostFiles::dir`], e.g. `bin/sshastra-terminal-<hash>`.
    pub path: String,
    pub size: u64,
}

/// Everything SSH Astra keeps on a Host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostFiles {
    /// The absolute path of `~/.sshastra` on the Host (it may not exist).
    pub dir: String,
    pub files: Vec<HostFile>,
    pub terminals: Vec<RunningDurable>,
}

/// What the listing command found.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Survey {
    pub(crate) home: String,
    pub(crate) files: Vec<HostFile>,
    pub(crate) sockets: Vec<DurableId>,
}

impl Survey {
    fn socket(&self, id: &DurableId) -> String {
        format!("{}/.sshastra/run/{id}.sock", self.home)
    }
}

/// The files SSH Astra keeps on `connection`'s Host and the Durable
/// Terminals running there.
pub async fn host_files(connection: &Connection) -> Result<HostFiles, DurableUnavailable> {
    let survey = survey(connection).await?;
    let terminals = running(connection, &survey).await;
    Ok(HostFiles {
        dir: format!("{}/.sshastra", survey.home),
        files: survey.files,
        terminals,
    })
}

/// The Durable Terminals running on `connection`'s Host.
pub async fn list(connection: &Connection) -> Result<Vec<RunningDurable>, DurableUnavailable> {
    let survey = survey(connection).await?;
    Ok(running(connection, &survey).await)
}

/// Ends Durable Terminal `id` on `connection`'s Host, as closing its tab
/// with End does. One that already ended is no error. A tab attached to it
/// learns that its shell ended.
pub async fn end(connection: &Connection, id: &DurableId) -> Result<(), DurableUnavailable> {
    let survey = survey(connection).await?;
    if !survey.sockets.contains(id) {
        return Ok(());
    }
    end_at(connection, survey.socket(id), id).await
}

/// Ends every Durable Terminal on `connection`'s Host, then removes
/// `~/.sshastra`. The next Durable Terminal on this Connection uploads the
/// helper again.
pub async fn clear(connection: &Connection) -> Result<(), DurableUnavailable> {
    let survey = survey(connection).await?;
    let ends = survey
        .sockets
        .iter()
        .map(|id| end_at(connection, survey.socket(id), id));
    let _ = tokio::time::timeout(CLEAR_TIMEOUT, join_all(ends)).await;
    let output = connection
        .exec(
            r#"rm -rf -- "$HOME/.sshastra""#,
            ExecLimits::within(COMMAND_TIMEOUT).with_output_limit(4096),
        )
        .await
        .map_err(failed("removing ~/.sshastra"))?;
    connection.durable.forget().await;
    if output.status != 0 {
        return Err(DurableUnavailable::Failed {
            reason: format!(
                "removing ~/.sshastra: {}",
                first_line(&output.stderr, "it exited with an error")
            ),
        });
    }
    Ok(())
}

async fn survey(connection: &Connection) -> Result<Survey, DurableUnavailable> {
    let output = connection
        .exec(
            SURVEY,
            ExecLimits::within(COMMAND_TIMEOUT).with_output_limit(SURVEY_LIMIT),
        )
        .await
        .map_err(failed("listing ~/.sshastra"))?;
    parse_survey(&output.stdout).ok_or_else(|| DurableUnavailable::Failed {
        reason: format!(
            "listing ~/.sshastra: {}",
            first_line(&output.stderr, "the Host reported no home directory")
        ),
    })
}

/// The listing command's answer; `None` without a usable home directory.
pub(crate) fn parse_survey(stdout: &[u8]) -> Option<Survey> {
    let text = String::from_utf8_lossy(stdout);
    let mut lines = text.lines();
    let home = lines.next()?.strip_prefix("home ")?.trim_end_matches('/');
    if !home.starts_with('/') {
        return None;
    }
    let mut survey = Survey {
        home: home.to_owned(),
        ..Survey::default()
    };
    for line in lines {
        if let Some(name) = line.strip_prefix("socket ") {
            if let Ok(id) = DurableId::try_from(name.to_owned()) {
                survey.sockets.push(id);
            }
        } else if let Some((size, path)) = line
            .strip_prefix("file ")
            .and_then(|rest| rest.split_once(' '))
        {
            survey.files.push(HostFile {
                path: path.to_owned(),
                size: size.parse().unwrap_or(0),
            });
        }
    }
    Some(survey)
}

/// Peeks at every socket; one that does not answer is not running (asking
/// the helper's `status` about it on the way removes a dead socket).
async fn running(connection: &Connection, survey: &Survey) -> Vec<RunningDurable> {
    let peeks = survey
        .sockets
        .iter()
        .map(|id| peek(connection, survey.socket(id), id));
    join_all(peeks).await.into_iter().flatten().collect()
}

async fn peek(connection: &Connection, socket: String, id: &DurableId) -> Option<RunningDurable> {
    let channel = match open_channel(connection, &socket, id).await {
        Ok(Ok(channel)) => channel,
        Ok(Err(reason)) => {
            log::info!("durable terminal {id} did not answer: {reason}");
            return None;
        }
        Err(_) => return None,
    };
    let (_, _, welcome) = hello(channel, Mode::Peek, 0, Size { cols: 0, rows: 0 })
        .await
        .ok()?;
    Some(RunningDurable {
        id: id.clone(),
        pid: welcome.pid,
        started_at: welcome.started_at,
        attached: welcome.attached_elsewhere,
    })
}

/// Attaches to the Durable Terminal at `socket` (taking it over from any
/// other client, without changing its size) and sends `TERMINATE`, then
/// waits for the helper to finish.
async fn end_at(
    connection: &Connection,
    socket: String,
    id: &DurableId,
) -> Result<(), DurableUnavailable> {
    let channel = match open_channel(connection, &socket, id).await {
        Ok(Ok(channel)) => channel,
        Ok(Err(reason)) => return Err(reason),
        Err(AttachError::Ended(_)) => return Ok(()),
        Err(AttachError::Failed(reason)) => return Err(reason),
    };
    let (mut channel, _, _) =
        hello(channel, Mode::Attach, u64::MAX, Size { cols: 0, rows: 0 }).await?;
    let mut terminate = Vec::new();
    ClientFrame::Terminate.encode(&mut terminate);
    channel
        .data_bytes(terminate)
        .await
        .map_err(|error| DurableUnavailable::Failed {
            reason: format!("ending the Durable Terminal: {error}"),
        })?;
    // The helper sends EXIT, removes its socket and closes the connection.
    let finished = tokio::time::timeout(END_TIMEOUT, async {
        let mut decoder = sshastra_terminal_helper::protocol::Decoder::new();
        loop {
            while let Ok(Some(frame)) = decoder.next_helper() {
                if matches!(frame, HelperFrame::Exit(_)) {
                    return;
                }
            }
            match channel.wait().await {
                Some(ChannelMsg::Data { data }) => decoder.push(&data),
                Some(ChannelMsg::Eof | ChannelMsg::Close) | None => return,
                Some(_) => {}
            }
        }
    })
    .await;
    let _ = channel.close().await;
    finished.map_err(|_| DurableUnavailable::Failed {
        reason: "the Durable Terminal did not end in time".into(),
    })
}

#[cfg(test)]
mod tests {
    use super::{parse_survey, HostFile};

    #[test]
    fn the_listing_names_files_and_running_sockets() {
        let survey = parse_survey(
            b"home /home/tester/\n\
              file 408472 bin/sshastra-terminal-0b8e9d4f89dee25e\n\
              file 2 run/0123456789abcdef.exit\n\
              socket fedcba9876543210\n\
              socket not-an-id\n\
              file  run/unreadable\n",
        )
        .unwrap();
        assert_eq!(survey.home, "/home/tester");
        assert_eq!(
            survey.files,
            [
                HostFile {
                    path: "bin/sshastra-terminal-0b8e9d4f89dee25e".into(),
                    size: 408472
                },
                HostFile {
                    path: "run/0123456789abcdef.exit".into(),
                    size: 2
                },
                HostFile {
                    path: "run/unreadable".into(),
                    size: 0
                },
            ]
        );
        assert_eq!(
            survey
                .sockets
                .iter()
                .map(|id| id.as_str())
                .collect::<Vec<_>>(),
            ["fedcba9876543210"]
        );
    }

    #[test]
    fn a_listing_without_a_home_directory_is_refused() {
        assert_eq!(parse_survey(b""), None);
        assert_eq!(parse_survey(b"home \n"), None);
        assert_eq!(parse_survey(b"file 1 x\n"), None);
        assert_eq!(parse_survey(b"home /root\n").unwrap().home, "/root");
    }
}
