//! A parser for the tmux control mode protocol (`tmux -CC`): what tmux
//! prints once control mode has started (after [`super::CONTROL_MODE_START`]).
//!
//! Every line outside a command reply is a notification starting with `%`.
//! A reply is the lines between `%begin <time> <number> <flags>` and the
//! `%end` (or, for a failed command, `%error`) with the same three numbers;
//! its lines may start with anything. A pane's output comes as
//! `%output %<pane> <data>` with control characters and backslashes as
//! three-digit octal escapes. Control mode ends with `%exit [reason]` and
//! the string terminator `ESC \`. Lines end with `\n`, or `\r\n` where the
//! terminal translates newlines.

use serde::{Deserialize, Serialize};

/// The start of a pane output line, as tmux prints it.
const OUTPUT: &[u8] = b"%output %";
/// The start of a pane output line sent when output is paused by age
/// (`refresh-client -f pause-after`).
const EXTENDED_OUTPUT: &[u8] = b"%extended-output %";
/// The string terminator tmux prints after `%exit`.
const STRING_TERMINATOR: &[u8] = b"\x1b\\";
/// Longest line kept; the rest of a longer line is dropped.
const MAX_LINE: usize = 4 * 1024 * 1024;

/// Whether `line` (from its first byte) is a pane output line of tmux
/// control mode.
pub(crate) fn is_pane_output_line(line: &[u8]) -> bool {
    line.starts_with(OUTPUT) || line.starts_with(EXTENDED_OUTPUT)
}

/// A tmux window, `@<n>` in the protocol.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct WindowId(pub u32);

/// A tmux pane, `%<n>` in the protocol.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct PaneId(pub u32);

/// A tmux session, `$<n>` in the protocol.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct SessionId(pub u32);

/// One thing tmux said in control mode.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ControlEvent {
    /// The answer to one command, in the order the commands were sent.
    /// `number` is tmux's own command number. `ok` is false for `%error`.
    /// `from_this_client` is false for a reply tmux sends on its own (the
    /// command that started control mode).
    Reply {
        number: u64,
        ok: bool,
        from_this_client: bool,
        lines: Vec<String>,
    },
    /// Bytes a pane printed, unescaped.
    Output { pane: PaneId, data: Vec<u8> },
    /// A change to windows, panes, sessions or clients.
    Notification(Notification),
    /// `%exit`: control mode is ending; `reason` is tmux's, if it gave one.
    Exit { reason: Option<String> },
}

/// The notifications of tmux control mode. Ones this parser does not know
/// (from a newer tmux) are [`Notification::Unknown`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Notification {
    WindowAdd {
        window: WindowId,
    },
    WindowClose {
        window: WindowId,
    },
    WindowRenamed {
        window: WindowId,
        name: String,
    },
    /// A window of another session.
    UnlinkedWindowAdd {
        window: WindowId,
    },
    UnlinkedWindowClose {
        window: WindowId,
    },
    UnlinkedWindowRenamed {
        window: WindowId,
        name: String,
    },
    /// A window's panes changed: `layout` is tmux's layout description
    /// (`checksum,WxH,x,y{...}` / `[...]`), `visible_layout` the one shown
    /// while a pane is zoomed (newer tmux), `flags` the window flags (`*`
    /// for the current window, `Z` when zoomed).
    LayoutChange {
        window: WindowId,
        layout: String,
        visible_layout: Option<String>,
        flags: String,
    },
    /// The active pane of a window changed.
    WindowPaneChanged {
        window: WindowId,
        pane: PaneId,
    },
    /// This client is now attached to `session`.
    SessionChanged {
        session: SessionId,
        name: String,
    },
    /// The attached session was renamed. Older tmux leaves out its id.
    SessionRenamed {
        session: Option<SessionId>,
        name: String,
    },
    /// The current window of the attached session changed.
    SessionWindowChanged {
        session: SessionId,
        window: WindowId,
    },
    /// A session was created or closed.
    SessionsChanged,
    /// Another client changed session.
    ClientSessionChanged {
        client: String,
        session: SessionId,
        name: String,
    },
    ClientDetached {
        client: String,
    },
    /// A pane entered or left a mode (copy mode).
    PaneModeChanged {
        pane: PaneId,
    },
    /// tmux stopped sending a pane's output (flow control).
    Pause {
        pane: PaneId,
    },
    Continue {
        pane: PaneId,
    },
    PasteBufferChanged {
        name: String,
    },
    PasteBufferDeleted {
        name: String,
    },
    Message {
        text: String,
    },
    ConfigError {
        text: String,
    },
    Unknown {
        line: String,
    },
}

/// What one [`ControlParser::feed`] read.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Fed {
    pub events: Vec<ControlEvent>,
    /// Set once control mode ended: the bytes of the chunk from this index
    /// on are no longer tmux's (they are the shell's again).
    pub ended: Option<usize>,
}

/// The reply being read.
struct Block {
    time: u64,
    number: u64,
    flags: u64,
    lines: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    /// At the start of a line outside a reply: `%`, the string terminator,
    /// or the end of control mode without one.
    LineStart,
    /// Within a line.
    Line,
    /// `%exit` was read; the string terminator follows.
    Exiting,
    /// Read the first byte of the string terminator.
    Terminator,
    Ended,
}

/// Reads tmux control mode output; see the module docs. Chunks may split
/// lines anywhere.
pub struct ControlParser {
    state: State,
    line: Vec<u8>,
    /// The line went over [`MAX_LINE`]: the rest of it is dropped.
    overlong: bool,
    block: Option<Block>,
}

impl Default for ControlParser {
    fn default() -> Self {
        Self::new()
    }
}

impl ControlParser {
    pub fn new() -> Self {
        Self {
            state: State::LineStart,
            line: Vec::new(),
            overlong: false,
            block: None,
        }
    }

    /// Reads the next chunk of control mode output.
    pub fn feed(&mut self, bytes: &[u8]) -> Fed {
        let mut fed = Fed::default();
        let mut at = 0;
        while at < bytes.len() {
            match self.state {
                State::Ended => break,
                State::LineStart if self.block.is_none() => match bytes[at] {
                    b'\r' | b'\n' => at += 1,
                    b'%' => self.state = State::Line,
                    b'\x1b' => {
                        self.state = State::Terminator;
                        at += 1;
                    }
                    // Not the protocol: the tmux client went away without
                    // `%exit` (killed), and its shell prints again.
                    _ => self.state = State::Ended,
                },
                State::LineStart => self.state = State::Line,
                State::Line => match bytes[at..].iter().position(|&b| b == b'\n') {
                    Some(newline) => {
                        self.push_line(&bytes[at..at + newline]);
                        at += newline + 1;
                        self.state = State::LineStart;
                        let line = std::mem::take(&mut self.line);
                        self.overlong = false;
                        self.read_line(line, &mut fed.events);
                    }
                    None => {
                        self.push_line(&bytes[at..]);
                        at = bytes.len();
                    }
                },
                State::Exiting => match bytes[at] {
                    b'\x1b' => {
                        self.state = State::Terminator;
                        at += 1;
                    }
                    b'\r' | b'\n' => at += 1,
                    _ => self.state = State::Ended,
                },
                State::Terminator => {
                    if bytes[at] == STRING_TERMINATOR[1] {
                        at += 1;
                    }
                    self.state = State::Ended;
                }
            }
        }
        if self.state == State::Ended {
            fed.ended = Some(at);
        }
        fed
    }

    fn push_line(&mut self, bytes: &[u8]) {
        if self.overlong {
            return;
        }
        if self.line.len() + bytes.len() > MAX_LINE {
            self.overlong = true;
            return;
        }
        self.line.extend_from_slice(bytes);
    }

    fn read_line(&mut self, mut line: Vec<u8>, events: &mut Vec<ControlEvent>) {
        if line.last() == Some(&b'\r') {
            line.pop();
        }
        if let Some(block) = &mut self.block {
            match block_guard(&line) {
                Some((ok, time, number, flags))
                    if (time, number, flags) == (block.time, block.number, block.flags) =>
                {
                    let block = self.block.take().expect("a reply is being read");
                    events.push(ControlEvent::Reply {
                        number: block.number,
                        ok,
                        from_this_client: block.flags & 1 == 1,
                        lines: block.lines,
                    });
                }
                _ => block
                    .lines
                    .push(String::from_utf8_lossy(&line).into_owned()),
            }
            return;
        }
        if let Some(rest) = line.strip_prefix(OUTPUT) {
            if let Some((pane, data)) = split_word(rest) {
                if let Some(pane) = number(pane) {
                    events.push(ControlEvent::Output {
                        pane: PaneId(pane),
                        data: unescape(data),
                    });
                    return;
                }
            }
        }
        if let Some(rest) = line.strip_prefix(EXTENDED_OUTPUT) {
            if let Some((pane, rest)) = split_word(rest) {
                let data = find(rest, b" : ").map(|at| &rest[at + 3..]);
                if let (Some(pane), Some(data)) = (number(pane), data) {
                    events.push(ControlEvent::Output {
                        pane: PaneId(pane),
                        data: unescape(data),
                    });
                    return;
                }
            }
        }
        let text = String::from_utf8_lossy(&line).into_owned();
        if let Some(begin) = text.strip_prefix("%begin ") {
            if let Some((time, number, flags)) = guard_numbers(begin) {
                self.block = Some(Block {
                    time,
                    number,
                    flags,
                    lines: Vec::new(),
                });
                return;
            }
        }
        if text == "%exit" || text.starts_with("%exit ") {
            let reason = text.strip_prefix("%exit ").map(str::to_owned);
            events.push(ControlEvent::Exit { reason });
            self.state = State::Exiting;
            return;
        }
        events.push(ControlEvent::Notification(notification(&text)));
    }
}

/// `%end` / `%error` with its numbers: `(ok, time, number, flags)`.
fn block_guard(line: &[u8]) -> Option<(bool, u64, u64, u64)> {
    let text = std::str::from_utf8(line).ok()?;
    let (ok, rest) = if let Some(rest) = text.strip_prefix("%end ") {
        (true, rest)
    } else {
        (false, text.strip_prefix("%error ")?)
    };
    let (time, number, flags) = guard_numbers(rest)?;
    Some((ok, time, number, flags))
}

fn guard_numbers(text: &str) -> Option<(u64, u64, u64)> {
    let mut words = text.split(' ');
    let time = words.next()?.parse().ok()?;
    let number = words.next()?.parse().ok()?;
    let flags = words.next()?.parse().ok()?;
    words.next().is_none().then_some((time, number, flags))
}

fn notification(line: &str) -> Notification {
    let unknown = || Notification::Unknown { line: line.into() };
    let (name, rest) = line.split_once(' ').unwrap_or((line, ""));
    let parsed = match name {
        "%window-add" => id(rest, '@').map(|w| Notification::WindowAdd {
            window: WindowId(w),
        }),
        "%window-close" => id(rest, '@').map(|w| Notification::WindowClose {
            window: WindowId(w),
        }),
        "%window-renamed" => with_text(rest, '@').map(|(w, name)| Notification::WindowRenamed {
            window: WindowId(w),
            name,
        }),
        "%unlinked-window-add" => id(rest, '@').map(|w| Notification::UnlinkedWindowAdd {
            window: WindowId(w),
        }),
        "%unlinked-window-close" => id(rest, '@').map(|w| Notification::UnlinkedWindowClose {
            window: WindowId(w),
        }),
        "%unlinked-window-renamed" => {
            with_text(rest, '@').map(|(w, name)| Notification::UnlinkedWindowRenamed {
                window: WindowId(w),
                name,
            })
        }
        "%layout-change" => {
            let mut words = rest.split(' ');
            let window = words.next().and_then(|w| id(w, '@'));
            let layout = words.next().filter(|l| !l.is_empty());
            let visible_layout = words.next().map(str::to_owned);
            let flags = words.collect::<Vec<_>>().join(" ");
            window
                .zip(layout)
                .map(|(window, layout)| Notification::LayoutChange {
                    window: WindowId(window),
                    layout: layout.into(),
                    visible_layout,
                    flags,
                })
        }
        "%window-pane-changed" => rest.split_once(' ').and_then(|(w, p)| {
            Some(Notification::WindowPaneChanged {
                window: WindowId(id(w, '@')?),
                pane: PaneId(id(p, '%')?),
            })
        }),
        "%session-changed" => with_text(rest, '$').map(|(s, name)| Notification::SessionChanged {
            session: SessionId(s),
            name,
        }),
        "%session-renamed" => Some(match with_text(rest, '$') {
            Some((s, name)) => Notification::SessionRenamed {
                session: Some(SessionId(s)),
                name,
            },
            None => Notification::SessionRenamed {
                session: None,
                name: rest.into(),
            },
        }),
        "%session-window-changed" => rest.split_once(' ').and_then(|(s, w)| {
            Some(Notification::SessionWindowChanged {
                session: SessionId(id(s, '$')?),
                window: WindowId(id(w, '@')?),
            })
        }),
        "%sessions-changed" => Some(Notification::SessionsChanged),
        "%client-session-changed" => {
            let mut words = rest.splitn(3, ' ');
            let client = words.next().map(str::to_owned);
            let session = words.next().and_then(|s| id(s, '$'));
            let name = words.next().map(str::to_owned);
            client
                .zip(session)
                .zip(name)
                .map(
                    |((client, session), name)| Notification::ClientSessionChanged {
                        client,
                        session: SessionId(session),
                        name,
                    },
                )
        }
        "%client-detached" => Some(Notification::ClientDetached {
            client: rest.into(),
        }),
        "%pane-mode-changed" => {
            id(rest, '%').map(|p| Notification::PaneModeChanged { pane: PaneId(p) })
        }
        "%pause" => id(rest, '%').map(|p| Notification::Pause { pane: PaneId(p) }),
        "%continue" => id(rest, '%').map(|p| Notification::Continue { pane: PaneId(p) }),
        "%paste-buffer-changed" => Some(Notification::PasteBufferChanged { name: rest.into() }),
        "%paste-buffer-deleted" => Some(Notification::PasteBufferDeleted { name: rest.into() }),
        "%message" => Some(Notification::Message { text: rest.into() }),
        "%config-error" => Some(Notification::ConfigError { text: rest.into() }),
        _ => None,
    };
    parsed.unwrap_or_else(unknown)
}

/// `<sigil><n>`, the whole of `word`.
fn id(word: &str, sigil: char) -> Option<u32> {
    word.strip_prefix(sigil)?.parse().ok()
}

/// `<sigil><n> <text>`.
fn with_text(rest: &str, sigil: char) -> Option<(u32, String)> {
    let (word, text) = rest.split_once(' ')?;
    Some((id(word, sigil)?, text.into()))
}

fn split_word(bytes: &[u8]) -> Option<(&[u8], &[u8])> {
    let space = bytes.iter().position(|&b| b == b' ')?;
    Some((&bytes[..space], &bytes[space + 1..]))
}

fn number(digits: &[u8]) -> Option<u32> {
    std::str::from_utf8(digits).ok()?.parse().ok()
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// Undoes tmux's escaping of pane output: `\ooo` is one byte; any other
/// backslash is itself.
fn unescape(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len());
    let mut at = 0;
    while at < data.len() {
        let byte = data[at];
        if byte == b'\\' {
            if let Some(&[a, b, c]) = data.get(at + 1..at + 4) {
                let octal = |d: u8| (b'0'..=b'7').contains(&d);
                if octal(a) && octal(b) && octal(c) {
                    let value = (u16::from(a - b'0') << 6)
                        | (u16::from(b - b'0') << 3)
                        | u16::from(c - b'0');
                    if let Ok(value) = u8::try_from(value) {
                        out.push(value);
                        at += 4;
                        continue;
                    }
                }
            }
        }
        out.push(byte);
        at += 1;
    }
    out
}
