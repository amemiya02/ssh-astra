//! Post-login commands: a Host's ordered list of commands typed into every
//! new shell of its Terminals (a new shell after a reconnect too, never a
//! Durable Terminal's shell attached to again). Each waits its delay after
//! the one before (or after startup), then, if it names one, for a text in
//! the output since then, at most [`LOGIN_WAIT_TIMEOUT`]; a text that never
//! shows stops the rest.
//!
//! The first command, when it has no delay and nothing to wait for, goes in
//! the shell's startup line ([`split`]); [`LoginRun`] types the others.

use std::collections::VecDeque;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::time::Instant;

/// The most commands a Host keeps.
pub const MAX_LOGIN_COMMANDS: usize = 20;
/// The longest delay before one command.
pub const MAX_LOGIN_DELAY_MS: u32 = 60_000;
/// How long a command waits for its text once its delay is over.
pub const LOGIN_WAIT_TIMEOUT: Duration = Duration::from_secs(30);

/// One post-login command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginCommand {
    /// Typed as written, then Enter. Blank types only Enter.
    #[serde(default)]
    pub command: String,
    /// Milliseconds to wait after the command before it (or startup).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub delay_ms: u32,
    /// After the delay, wait until the output since the command before
    /// shows this text (escape sequences left out).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_for: Option<String>,
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

impl LoginCommand {
    /// Typed with the startup line: no delay and nothing to wait for.
    fn immediate(&self) -> bool {
        self.delay_ms == 0 && self.wait_for.is_none()
    }
}

/// The list as kept: commands with neither text nor a text to wait for
/// left out, an empty wait text as none, delays capped, at most
/// [`MAX_LOGIN_COMMANDS`].
pub(crate) fn normalize(commands: Vec<LoginCommand>) -> Vec<LoginCommand> {
    commands
        .into_iter()
        .map(|mut command| {
            command.wait_for = command.wait_for.filter(|text| !text.is_empty());
            command.delay_ms = command.delay_ms.min(MAX_LOGIN_DELAY_MS);
            command
        })
        .filter(|command| !command.command.trim().is_empty() || command.wait_for.is_some())
        .take(MAX_LOGIN_COMMANDS)
        .collect()
}

/// The command typed with the startup line, if the first one can be, and
/// the commands [`LoginRun`] types after it.
pub(crate) fn split(commands: &[LoginCommand]) -> (Option<String>, Vec<LoginCommand>) {
    let commands = normalize(commands.to_vec());
    match commands.split_first() {
        Some((first, rest)) if first.immediate() && !first.command.trim().is_empty() => {
            (Some(first.command.clone()), rest.to_vec())
        }
        _ => (None, commands),
    }
}

/// What [`LoginRun::step`] asks for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LoginStep {
    /// Type this command and Enter.
    Type(String),
    /// This text never showed: the rest are not typed.
    TimedOut { wait_for: String },
}

/// Types the post-login commands after a shell's startup, one by one.
pub(crate) struct LoginRun {
    queue: VecDeque<LoginCommand>,
    /// When startup ended or the last command was typed.
    since: Instant,
    /// Whether the head's text showed since then.
    found: bool,
    /// The visible output since then, cut to the head's text length.
    seen: Vec<u8>,
    escapes: EscapeState,
}

impl LoginRun {
    pub(crate) fn start(commands: Vec<LoginCommand>, now: Instant) -> Option<Self> {
        (!commands.is_empty()).then(|| Self {
            queue: commands.into(),
            since: now,
            found: false,
            seen: Vec::new(),
            escapes: EscapeState::Text,
        })
    }

    /// Screen output of the shell, as shown.
    pub(crate) fn output(&mut self, bytes: &[u8]) {
        let waiting = !self.found;
        let Some(text) = self
            .queue
            .front()
            .and_then(|head| head.wait_for.as_deref())
            .filter(|_| waiting)
        else {
            // Kept in step, so a sequence split across chunks stays out.
            for &byte in bytes {
                self.escapes.feed(byte);
            }
            return;
        };
        let text = text.as_bytes();
        for &byte in bytes {
            if let Some(byte) = self.escapes.feed(byte) {
                self.seen.push(byte);
            }
        }
        if self.seen.windows(text.len()).any(|window| window == text) {
            self.found = true;
            self.seen.clear();
        } else {
            let keep = text.len().saturating_sub(1);
            let cut = self.seen.len().saturating_sub(keep);
            self.seen.drain(..cut);
        }
    }

    /// When [`step`](Self::step) has something to do next.
    pub(crate) fn deadline(&self) -> Option<Instant> {
        let head = self.queue.front()?;
        let due = self.since + Duration::from_millis(head.delay_ms.into());
        Some(match &head.wait_for {
            Some(_) if !self.found => due + LOGIN_WAIT_TIMEOUT,
            _ => due,
        })
    }

    /// What to do at `now`, if anything. `None` from then on once the run
    /// is over ([`is_done`](Self::is_done)).
    pub(crate) fn step(&mut self, now: Instant) -> Option<LoginStep> {
        let head = self.queue.front()?;
        let due = self.since + Duration::from_millis(head.delay_ms.into());
        if now < due {
            return None;
        }
        if let Some(wait_for) = head.wait_for.as_ref().filter(|_| !self.found) {
            if now < due + LOGIN_WAIT_TIMEOUT {
                return None;
            }
            let wait_for = wait_for.clone();
            self.queue.clear();
            return Some(LoginStep::TimedOut { wait_for });
        }
        let command = self.queue.pop_front()?.command;
        self.since = now;
        self.found = false;
        self.seen.clear();
        Some(LoginStep::Type(command))
    }

    pub(crate) fn is_done(&self) -> bool {
        self.queue.is_empty()
    }
}

/// Leaves escape sequences (CSI, OSC and other strings, two-byte ones) and
/// carriage returns out of the text a command waits for.
#[derive(Debug, Clone, Copy)]
enum EscapeState {
    Text,
    Escape,
    Csi,
    String,
    StringEscape,
}

impl EscapeState {
    fn feed(&mut self, byte: u8) -> Option<u8> {
        let (next, kept) = match (*self, byte) {
            (Self::Text, 0x1b) => (Self::Escape, None),
            (Self::Text, b'\r') => (Self::Text, None),
            (Self::Text, byte) => (Self::Text, Some(byte)),
            (Self::Escape, b'[') => (Self::Csi, None),
            (Self::Escape, b']' | b'P' | b'_' | b'^' | b'X') => (Self::String, None),
            (Self::Escape, _) => (Self::Text, None),
            (Self::Csi, 0x40..=0x7e) => (Self::Text, None),
            (Self::Csi, _) => (Self::Csi, None),
            (Self::String, 0x07) => (Self::Text, None),
            (Self::String, 0x1b) => (Self::StringEscape, None),
            (Self::String, _) => (Self::String, None),
            (Self::StringEscape, b'\\') => (Self::Text, None),
            (Self::StringEscape, _) => (Self::String, None),
        };
        *self = next;
        kept
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn command(command: &str, delay_ms: u32, wait_for: Option<&str>) -> LoginCommand {
        LoginCommand {
            command: command.into(),
            delay_ms,
            wait_for: wait_for.map(str::to_owned),
        }
    }

    #[test]
    fn an_immediate_first_command_goes_with_the_startup_line() {
        let (first, rest) = split(&[command("tmux attach", 0, None), command("ls", 500, None)]);
        assert_eq!(first.as_deref(), Some("tmux attach"));
        assert_eq!(rest, [command("ls", 500, None)]);

        let (first, rest) = split(&[command("ls", 500, None)]);
        assert_eq!(first, None);
        assert_eq!(rest, [command("ls", 500, None)]);

        let (first, rest) = split(&[command("sudo -i", 0, Some("$ "))]);
        assert_eq!(first, None);
        assert_eq!(rest.len(), 1);
    }

    #[test]
    fn normalize_drops_empty_commands_and_caps_delays() {
        let kept = normalize(vec![
            command("  ", 0, None),
            command("", 0, Some("")),
            command("", 0, Some("Press Enter")),
            command("ls", 999_999, None),
        ]);
        assert_eq!(
            kept,
            [
                command("", 0, Some("Press Enter")),
                command("ls", MAX_LOGIN_DELAY_MS, None)
            ]
        );
        assert_eq!(
            normalize(vec![command("ls", 0, None); 30]).len(),
            MAX_LOGIN_COMMANDS
        );
    }

    #[test]
    fn commands_are_typed_in_order_after_their_delays() {
        let start = Instant::now();
        let mut run = LoginRun::start(
            vec![command("one", 0, None), command("two", 1500, None)],
            start,
        )
        .unwrap();
        assert_eq!(run.deadline(), Some(start));
        assert_eq!(run.step(start), Some(LoginStep::Type("one".into())));
        let typed = start + Duration::from_millis(100);
        assert_eq!(run.step(typed), None);
        assert_eq!(run.deadline(), Some(start + Duration::from_millis(1500)));
        assert_eq!(run.step(start + Duration::from_millis(1499)), None);
        assert_eq!(
            run.step(start + Duration::from_millis(1500)),
            Some(LoginStep::Type("two".into()))
        );
        assert!(run.is_done());
        assert_eq!(run.deadline(), None);
    }

    #[test]
    fn a_command_waits_for_its_text_in_the_visible_output() {
        let start = Instant::now();
        let mut run =
            LoginRun::start(vec![command("secret", 0, Some("Password:"))], start).unwrap();
        assert_eq!(run.step(start), None);
        assert_eq!(run.deadline(), Some(start + LOGIN_WAIT_TIMEOUT));
        // Split across chunks and coloured.
        run.output(b"\x1b[1mPass");
        run.output(b"\x1b]0;title\x07wo\x1b[0mrd:");
        assert_eq!(run.deadline(), Some(start));
        let later = start + Duration::from_millis(10);
        assert_eq!(run.step(later), Some(LoginStep::Type("secret".into())));
    }

    #[test]
    fn a_text_that_never_shows_stops_the_rest() {
        let start = Instant::now();
        let mut run = LoginRun::start(
            vec![command("a", 0, Some("ready>")), command("b", 0, None)],
            start,
        )
        .unwrap();
        run.output(b"not yet");
        assert_eq!(run.step(start + LOGIN_WAIT_TIMEOUT / 2), None);
        assert_eq!(
            run.step(start + LOGIN_WAIT_TIMEOUT),
            Some(LoginStep::TimedOut {
                wait_for: "ready>".into()
            })
        );
        assert!(run.is_done());
    }

    #[test]
    fn the_text_counts_only_from_the_command_before() {
        let start = Instant::now();
        let mut run = LoginRun::start(
            vec![command("a", 0, None), command("b", 0, Some("ok"))],
            start,
        )
        .unwrap();
        run.output(b"ok");
        assert_eq!(run.step(start), Some(LoginStep::Type("a".into())));
        assert_eq!(run.step(start), None);
        run.output(b"o");
        run.output(b"k");
        assert_eq!(run.step(start), Some(LoginStep::Type("b".into())));
    }
}
