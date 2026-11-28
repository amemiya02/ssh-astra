//! A Host's environment variables, read for `$NAME` in the File panel's path bar.

use std::time::Duration;

use super::{FsError, FsResult};
use crate::ssh::{Connection, ExecError, ExecLimits, ExecOutput};

/// A value is a path, so it is short; the command answers at once.
const LIMITS: ExecLimits = ExecLimits::within(Duration::from_secs(5)).with_output_limit(64 * 1024);

/// `printenv`'s exit status for a variable that is not set.
const NOT_SET: u32 = 1;

/// A letter or `_`, then letters, digits or `_`: the only text ever put into the command.
pub fn is_variable_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// The value of `name` in the environment commands on the Host start with,
/// `None` when it is not set. The value is returned as text, never run.
pub(super) async fn variable(connection: &Connection, name: &str) -> FsResult<Option<String>> {
    if !is_variable_name(name) {
        return Err(FsError::InvalidName);
    }
    let output = connection
        .exec(&format!("printenv {name}"), LIMITS)
        .await
        .map_err(|error| match error {
            ExecError::TimedOut => FsError::CommandTimedOut,
            error => FsError::EnvironmentUnavailable(error.to_string()),
        })?;
    value(output)
}

fn value(output: ExecOutput) -> FsResult<Option<String>> {
    match output.status {
        0 => {
            let mut text = String::from_utf8(output.stdout)
                .map_err(|_| FsError::EnvironmentUnavailable("the value is not UTF-8".into()))?;
            if text.ends_with('\n') {
                text.pop();
            }
            Ok(Some(text))
        }
        NOT_SET if output.stdout.is_empty() => Ok(None),
        status => {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stderr = stderr.trim();
            Err(FsError::EnvironmentUnavailable(if stderr.is_empty() {
                format!("printenv (exit status {status})")
            } else {
                stderr.to_owned()
            }))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn output(status: u32, stdout: &[u8], stderr: &[u8]) -> ExecOutput {
        ExecOutput {
            stdout: stdout.to_vec(),
            stderr: stderr.to_vec(),
            status,
        }
    }

    #[test]
    fn only_plain_names_are_variable_names() {
        for name in ["HOME", "_", "a1", "APP_DIR"] {
            assert!(is_variable_name(name), "{name}");
        }
        for name in ["", "1A", "A-B", "A B", "$(id)", "A;B", "Ä"] {
            assert!(!is_variable_name(name), "{name}");
        }
    }

    #[test]
    fn a_value_keeps_everything_but_the_final_newline() {
        assert_eq!(
            value(output(0, b"/srv/$HOME `x`\n", b"")),
            Ok(Some("/srv/$HOME `x`".into()))
        );
        assert_eq!(value(output(0, b"\n", b"")), Ok(Some(String::new())));
        assert_eq!(value(output(1, b"", b"")), Ok(None));
    }

    #[test]
    fn a_failed_command_says_why() {
        assert_eq!(
            value(output(127, b"", b"sh: printenv: not found\n")),
            Err(FsError::EnvironmentUnavailable(
                "sh: printenv: not found".into()
            ))
        );
        assert_eq!(
            value(output(0, b"\xff", b"")),
            Err(FsError::EnvironmentUnavailable(
                "the value is not UTF-8".into()
            ))
        );
    }
}
