//! Getting the helper onto a Host: the probe, the upload and the check that
//! the file on the Host is exactly the app's (ADR 0004). The result is kept
//! on the Connection, so this runs once per Connection.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;

use super::{helper, DurableUnavailable, Helper, HelperArch};
use crate::ssh::{shell_quote, Connection, ExecError, ExecLimits};

/// Every command the helper setup runs is bounded by this.
pub(super) const COMMAND_TIMEOUT: Duration = Duration::from_secs(10);
/// The longest an upload of the helper's bytes may take.
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(60);

const PROBE: &str = r#"uname -sm; printf '%s\n' "$HOME""#;
/// Linux's socket path limit (107 bytes) minus `/.sshastra/run/<16 hex>.sock`
/// (36 bytes).
const MAX_HOME: usize = 107 - 36;

/// The helper, checked and ready to run on one Connection's Host.
#[derive(Debug)]
pub(crate) struct Installed {
    /// The helper's absolute path on the Host.
    pub(crate) bin: String,
    /// `$HOME` on the Host; the helper's directory is `<home>/.sshastra`.
    pub(crate) home: String,
}

impl Installed {
    pub(crate) fn socket(&self, id: &super::DurableId) -> String {
        format!("{}/.sshastra/run/{id}.sock", self.home)
    }
}

/// What a Connection remembers about Durable Terminals on its Host.
#[derive(Default)]
pub(crate) struct ConnectionDurable {
    /// The probe and check result, once known. Failures that may pass
    /// (a timeout, a full disk) are not kept.
    setup: Mutex<Option<Result<Arc<Installed>, DurableUnavailable>>>,
    /// The server refused a `direct-streamlocal` channel, so attaches go
    /// through the helper's `attach` mode on an exec channel.
    pub(crate) exec_fallback: AtomicBool,
}

impl ConnectionDurable {
    pub(crate) fn use_exec_fallback(&self) {
        self.exec_fallback.store(true, Ordering::Relaxed);
    }

    pub(crate) fn exec_fallback(&self) -> bool {
        self.exec_fallback.load(Ordering::Relaxed)
    }

    /// The helper was removed from the Host: the next Durable Terminal
    /// probes and uploads again.
    pub(crate) async fn forget(&self) {
        *self.setup.lock().await = None;
    }
}

/// The helper on `connection`'s Host, probed, uploaded and checked on first
/// use.
pub(crate) async fn prepare(connection: &Connection) -> Result<Arc<Installed>, DurableUnavailable> {
    let mut setup = connection.durable.setup.lock().await;
    if let Some(known) = setup.as_ref() {
        return known.clone();
    }
    let result = install(connection).await;
    if !matches!(result, Err(DurableUnavailable::Failed { .. })) {
        *setup = Some(result.clone());
    }
    result
}

async fn install(connection: &Connection) -> Result<Arc<Installed>, DurableUnavailable> {
    let probe = connection
        .exec(
            PROBE,
            ExecLimits::within(COMMAND_TIMEOUT).with_output_limit(4096),
        )
        .await
        .map_err(failed("probing the Host"))?;
    let (arch, home) = parse_probe(&probe.stdout, probe.status)?;
    let helper = helper(arch).ok_or(DurableUnavailable::NotIncluded)?;
    let bin = format!("{home}/.sshastra/bin/{}", helper.file_name());
    let installed = Installed { bin, home };
    match check(connection, &installed, helper).await? {
        Check::Same => {}
        found => {
            if found == Check::Different {
                remove(connection, &installed).await?;
            }
            // An upload that fails here may leave the old file: the check
            // after it decides.
            let uploaded = upload(connection, &installed, helper).await;
            match check(connection, &installed, helper).await? {
                Check::Same => {}
                Check::Missing => uploaded?,
                Check::Different => return Err(DurableUnavailable::HelperChanged),
            }
        }
    }
    Ok(Arc::new(installed))
}

/// The probe's answer: `uname -sm`, then `$HOME`.
pub(crate) fn parse_probe(
    stdout: &[u8],
    status: u32,
) -> Result<(HelperArch, String), DurableUnavailable> {
    let text = String::from_utf8_lossy(stdout);
    let mut lines = text.lines();
    let system = lines.next().unwrap_or("").trim().to_owned();
    let arch = match (status, system.split_once(' ')) {
        (0, Some(("Linux", "x86_64"))) => HelperArch::X86_64,
        (0, Some(("Linux", "aarch64" | "arm64"))) => HelperArch::Aarch64,
        _ => {
            let system = if system.is_empty() {
                "an unknown system".to_owned()
            } else {
                system
            };
            return Err(DurableUnavailable::UnsupportedSystem { system });
        }
    };
    let home = lines.next().unwrap_or("").trim_end_matches('/').to_owned();
    if !home.starts_with('/') || home.contains(['\0', '\n']) {
        return Err(DurableUnavailable::Failed {
            reason: format!("the Host reported no usable home directory ({home:?})"),
        });
    }
    if home.len() > MAX_HOME {
        return Err(DurableUnavailable::HomeTooLong { home });
    }
    Ok((arch, home))
}

#[derive(Debug, PartialEq, Eq)]
enum Check {
    Same,
    Different,
    Missing,
}

/// Reads the helper back and compares its SHA-256 with the embedded one.
/// The Host's own `sha256sum` is never trusted.
async fn check(
    connection: &Connection,
    installed: &Installed,
    helper: &Helper,
) -> Result<Check, DurableUnavailable> {
    let command = format!("cat -- {}", shell_quote(&installed.bin));
    let limits = ExecLimits::within(COMMAND_TIMEOUT).with_output_limit(helper.bytes.len() + 1);
    match connection.exec(&command, limits).await {
        Ok(output) if output.status == 0 => {
            let same = <[u8; 32]>::from(Sha256::digest(&output.stdout)) == helper.sha256;
            Ok(if same { Check::Same } else { Check::Different })
        }
        Ok(_) => Ok(Check::Missing),
        Err(ExecError::OutputLimit) => Ok(Check::Different),
        Err(error) => Err(failed("checking the helper")(error)),
    }
}

async fn remove(connection: &Connection, installed: &Installed) -> Result<(), DurableUnavailable> {
    let command = format!("rm -f -- {}", shell_quote(&installed.bin));
    connection
        .exec(&command, ExecLimits::within(COMMAND_TIMEOUT))
        .await
        .map_err(failed("removing the changed helper"))?;
    Ok(())
}

/// Streams the helper as stdin into a private temporary file beside its
/// final name, then renames it into place. No SFTP, so this works where the
/// File panel cannot.
async fn upload(
    connection: &Connection,
    installed: &Installed,
    helper: &Helper,
) -> Result<(), DurableUnavailable> {
    let dir = shell_quote(&format!("{}/.sshastra/bin", installed.home));
    let bin = shell_quote(&installed.bin);
    let tmp = shell_quote(&format!(
        "{}.{}.tmp",
        installed.bin,
        uuid::Uuid::new_v4().simple()
    ));
    let command = format!(
        "umask 077 && mkdir -p -- {dir} && cat > {tmp} && chmod 700 {tmp} && mv -f -- {tmp} {bin} \
         || {{ status=$?; rm -f -- {tmp}; exit $status; }}"
    );
    let mut stream = connection
        .open_exec_stream(&command, COMMAND_TIMEOUT)
        .await
        .map_err(failed("uploading the helper"))?;
    let mut stdin = stream.take_stdin();
    let _stdout = stream.take_stdout();
    let sent = tokio::time::timeout(UPLOAD_TIMEOUT, async {
        stdin.write_all(helper.bytes).await?;
        stdin.shutdown().await
    })
    .await;
    let reason = match sent {
        Ok(Ok(())) => None,
        Ok(Err(error)) => Some(error.to_string()),
        Err(_) => Some("the upload did not finish in time".to_owned()),
    };
    if let Some(reason) = reason {
        return Err(DurableUnavailable::Failed {
            reason: format!("uploading the helper: {reason}"),
        });
    }
    let output = stream
        .finish(COMMAND_TIMEOUT)
        .await
        .map_err(failed("uploading the helper"))?;
    if output.status != 0 {
        return Err(DurableUnavailable::Failed {
            reason: format!(
                "uploading the helper: {}",
                first_line(&output.stderr, "it exited with an error")
            ),
        });
    }
    Ok(())
}

pub(super) fn failed(step: &'static str) -> impl Fn(ExecError) -> DurableUnavailable {
    move |error| DurableUnavailable::Failed {
        reason: format!("{step}: {error}"),
    }
}

pub(super) fn first_line(bytes: &[u8], fallback: &str) -> String {
    let text = String::from_utf8_lossy(bytes);
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or(fallback)
        .to_owned()
}

#[cfg(test)]
mod tests {
    use super::{parse_probe, DurableUnavailable, HelperArch};

    #[test]
    fn linux_on_x86_64_and_arm64_is_supported() {
        assert_eq!(
            parse_probe(b"Linux x86_64\n/home/tester\n", 0),
            Ok((HelperArch::X86_64, "/home/tester".to_owned()))
        );
        for machine in ["aarch64", "arm64"] {
            let output = format!("Linux {machine}\n/root/\n");
            assert_eq!(
                parse_probe(output.as_bytes(), 0),
                Ok((HelperArch::Aarch64, "/root".to_owned()))
            );
        }
    }

    #[test]
    fn other_systems_are_named_in_the_reason() {
        for (output, status, system) in [
            (&b"Darwin arm64\n/Users/me\n"[..], 0, "Darwin arm64"),
            (b"FreeBSD amd64\n/home/me\n", 0, "FreeBSD amd64"),
            (b"Linux armv7l\n/home/pi\n", 0, "Linux armv7l"),
            (b"", 127, "an unknown system"),
        ] {
            assert_eq!(
                parse_probe(output, status),
                Err(DurableUnavailable::UnsupportedSystem {
                    system: system.to_owned()
                })
            );
        }
    }

    #[test]
    fn a_home_too_long_for_the_socket_path_is_refused() {
        let fits = format!("/{}", "h".repeat(70));
        let output = format!("Linux x86_64\n{fits}\n");
        assert!(parse_probe(output.as_bytes(), 0).is_ok());
        // `<home>/.sshastra/run/<16 hex>.sock` is the home plus 36 bytes.
        assert_eq!(
            format!("{fits}/.sshastra/run/0123456789abcdef.sock").len(),
            107
        );

        let long = format!("/{}", "h".repeat(71));
        let output = format!("Linux x86_64\n{long}\n");
        assert_eq!(
            parse_probe(output.as_bytes(), 0),
            Err(DurableUnavailable::HomeTooLong { home: long })
        );
    }
}
