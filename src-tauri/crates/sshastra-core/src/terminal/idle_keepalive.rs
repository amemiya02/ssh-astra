//! Idle keepalive: a Host option that keeps a shell's own idle timeout
//! (bash's and zsh's `TMOUT`) from ending a Terminal left at an empty
//! prompt. Only a whole line resets such a timeout, so the keepalive is an
//! empty line, typed once the Terminal has been quiet for the interval at
//! an idle prompt Shell integration found; [`super::ShellOutput`] hides the
//! shell's reply (the newline and the repeated prompt), so neither the
//! screen nor the history changes. [`IdleKeepalive`] decides when; the
//! remote Terminal also holds it back while anything else owns the shell
//! (startup, post-login commands, an In-terminal transfer, tmux view,
//! Broadcast, Browse mode, a replay).

use std::time::{Duration, Instant};

use super::ShellScreen;
use crate::ssh::looks_like_secret_prompt;

/// Why no keepalive is due at an otherwise quiet Terminal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeepaliveHold {
    /// The shell is not at an idle empty prompt: a command runs, or
    /// something was typed at the prompt and not yet run.
    NotIdle,
    /// A full-screen program left the alternate screen on.
    AlternateScreen,
    /// The cursor line asks for a password, passphrase or code.
    SecretPrompt,
}

/// When one remote shell is due its next keepalive.
#[derive(Debug)]
pub struct IdleKeepalive {
    interval: Duration,
    quiet_since: Instant,
    screen: ShellScreen,
    line: CursorLine,
}

impl IdleKeepalive {
    pub fn new(interval: Duration, now: Instant) -> Self {
        Self {
            interval,
            quiet_since: now,
            screen: ShellScreen::default(),
            line: CursorLine::default(),
        }
    }

    /// Output, input or a new prompt: the quiet interval starts again.
    pub fn activity(&mut self, now: Instant) {
        self.quiet_since = now;
    }

    /// A keepalive was typed at `now`.
    pub fn sent(&mut self, now: Instant) {
        self.quiet_since = now;
    }

    /// Output the screen shows.
    pub fn screen(&mut self, output: &[u8]) {
        self.screen.feed(output);
        self.line.feed(output);
    }

    /// Why none may be sent; `idle_prompt`: Shell integration says the
    /// shell shows an empty prompt with nothing typed since.
    pub fn hold(&self, idle_prompt: bool) -> Option<KeepaliveHold> {
        if !idle_prompt {
            Some(KeepaliveHold::NotIdle)
        } else if self.screen.full_screen() {
            Some(KeepaliveHold::AlternateScreen)
        } else if looks_like_secret_prompt(&self.line.text()) {
            Some(KeepaliveHold::SecretPrompt)
        } else {
            None
        }
    }

    /// When the next keepalive is due, unless one is held back.
    pub fn due(&self, idle_prompt: bool) -> Option<Instant> {
        self.hold(idle_prompt)
            .is_none()
            .then(|| self.quiet_since + self.interval)
    }
}

/// The longest cursor line kept; a prompt is far shorter.
const MAX_LINE: usize = 1024;

/// The text on the cursor's line, roughly: what was printed since the last
/// carriage return or line feed, without control sequences.
#[derive(Debug, Default)]
struct CursorLine {
    text: Vec<u8>,
    state: LineState,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum LineState {
    #[default]
    Ground,
    Esc,
    Csi,
    Osc,
    OscEsc,
}

impl CursorLine {
    fn feed(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.state = match (self.state, b) {
                (LineState::Osc, 0x07) | (LineState::OscEsc, b'\\') => LineState::Ground,
                (LineState::Osc | LineState::OscEsc, 0x1b) => LineState::OscEsc,
                (LineState::Osc | LineState::OscEsc, _) => LineState::Osc,
                (_, 0x1b) => LineState::Esc,
                (LineState::Esc, b'[') => LineState::Csi,
                (LineState::Esc, b']') => LineState::Osc,
                (LineState::Esc, _) => LineState::Ground,
                (LineState::Csi, 0x40..=0x7e) => LineState::Ground,
                (LineState::Csi, _) => LineState::Csi,
                (LineState::Ground, b'\r' | b'\n') => {
                    self.text.clear();
                    LineState::Ground
                }
                (LineState::Ground, 0x08) => {
                    // One character back: its UTF-8 continuation bytes too.
                    while let Some(last) = self.text.pop() {
                        if last & 0xc0 != 0x80 {
                            break;
                        }
                    }
                    LineState::Ground
                }
                (LineState::Ground, b) => {
                    if b >= 0x20 && self.text.len() < MAX_LINE {
                        self.text.push(b);
                    }
                    LineState::Ground
                }
            };
        }
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.text).into_owned()
    }
}
