//! tmux view: a remote Terminal in which the user started tmux in control
//! mode (`tmux -CC`). [`TmuxView`] is the stage of a Terminal's output that
//! owns whether the Terminal is in tmux view: it finds the start of control
//! mode in screen output, hands everything tmux prints from there to the
//! [`ControlParser`] instead of the screen, and gives the output after
//! control mode ends back to the screen.
//!
//! While a Terminal is in tmux view, nothing tmux prints reaches its own
//! screen, so none of it is a screen byte: it is not counted by output
//! offsets or backpressure, not logged or recorded, and not in a saved
//! screen. tmux's notifications, command replies and pane output are
//! [`TmuxEvent::Control`] events instead. Pane output counts toward the
//! Terminal's backpressure ([`super::OutputFlow`]) like screen output: the
//! views that write it acknowledge it.

mod action;
pub(crate) mod client;
mod control;
pub mod history;
mod session;

pub use action::{Direction, SplitOrientation, TmuxAction};
pub(crate) use control::is_pane_output_line;
pub use control::{ControlEvent, ControlParser, Fed, Notification, PaneId, SessionId, WindowId};
pub use session::TmuxSession;

use serde::Serialize;

/// What tmux prints when control mode starts with `-CC`: a DCS sequence
/// that terminals which do not know it ignore.
pub const CONTROL_MODE_START: &[u8] = b"\x1bP1000p";

/// The answer to one command sent with [`super::Terminal::tmux_command`]:
/// `ok` is false when tmux reported an error, `lines` what it printed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TmuxReply {
    pub ok: bool,
    pub lines: Vec<String>,
}

/// A Terminal entering, using or leaving tmux view.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TmuxEvent {
    /// tmux control mode started: the Terminal is in tmux view.
    Entered,
    /// Something tmux said in control mode (never [`ControlEvent::Exit`]:
    /// that is [`TmuxEvent::Left`]).
    Control(ControlEvent),
    /// The Terminal is no longer in tmux view and shows its shell again.
    Left(TmuxLeft),
    /// What draws a tmux pane as tmux holds it, history included, from a
    /// full reset ([`history`]): it replaces whatever the pane showed, and
    /// the pane's output after it follows on. Counted and acknowledged like
    /// pane output.
    History { pane: PaneId, data: Vec<u8> },
    /// The session tmux view shows, as tmux reported it: a new shell
    /// attaches to it again after a dropped Connection, and a restarted app
    /// passes it back ([`crate::ssh::RemoteTerminalOptions::tmux_session`]).
    Session(TmuxSession),
    /// A new shell was to attach to the tmux session again, but tmux has no
    /// such session any more (or the attach could not be typed): the
    /// Terminal stays at its shell.
    NotResumed,
}

/// Why a Terminal left tmux view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "reason",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TmuxLeft {
    /// Control mode ended (`%exit`, with tmux's reason if it gave one), or
    /// the tmux client went away without saying so.
    Exited { message: Option<String> },
    /// The Connection dropped, taking the tmux client with the shell. The
    /// tmux session itself goes on running on the Host.
    ConnectionLost,
}

/// One piece of a Terminal's output after the tmux view stage, in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Piece {
    /// Bytes for the Terminal's own screen.
    Screen(Vec<u8>),
    Tmux(TmuxEvent),
}

/// The tmux view stage of one Terminal; see the module docs.
#[derive(Default)]
pub struct TmuxView {
    /// The end of the last screen output, held back because it may be the
    /// start of [`CONTROL_MODE_START`].
    held: Vec<u8>,
    /// Set while in tmux view.
    control: Option<ControlParser>,
    /// The reason of the `%exit` read, until control mode is over.
    exit: Option<Option<String>>,
}

impl TmuxView {
    pub fn new() -> Self {
        Self::default()
    }

    /// Whether the Terminal is in tmux view.
    pub fn is_active(&self) -> bool {
        self.control.is_some()
    }

    /// Splits the next chunk of output into screen output and tmux events.
    /// Output a pane printed in one go comes as one [`ControlEvent::Output`].
    pub fn feed(&mut self, bytes: Vec<u8>) -> Vec<Piece> {
        let mut pieces = Vec::new();
        let mut bytes = if self.held.is_empty() {
            bytes
        } else {
            let mut held = std::mem::take(&mut self.held);
            held.extend_from_slice(&bytes);
            held
        };
        loop {
            if let Some(parser) = &mut self.control {
                let fed = parser.feed(&bytes);
                for event in fed.events {
                    match event {
                        // Told with leaving tmux view, once the terminator is read.
                        ControlEvent::Exit { reason } => self.exit = Some(reason),
                        ControlEvent::Output { pane, data } => {
                            match pieces.last_mut() {
                                Some(Piece::Tmux(TmuxEvent::Control(ControlEvent::Output {
                                    pane: last,
                                    data: joined,
                                }))) if *last == pane => joined.extend_from_slice(&data),
                                _ => pieces.push(Piece::Tmux(TmuxEvent::Control(
                                    ControlEvent::Output { pane, data },
                                ))),
                            }
                        }
                        event => pieces.push(Piece::Tmux(TmuxEvent::Control(event))),
                    }
                }
                let Some(ended) = fed.ended else {
                    return pieces;
                };
                self.control = None;
                let message = self.exit.take().flatten();
                pieces.push(Piece::Tmux(TmuxEvent::Left(TmuxLeft::Exited { message })));
                bytes.drain(..ended);
                continue;
            }
            match find_start(&bytes) {
                Start::At(at) => {
                    let rest = bytes.split_off(at + CONTROL_MODE_START.len());
                    bytes.truncate(at);
                    if !bytes.is_empty() {
                        pieces.push(Piece::Screen(bytes));
                    }
                    pieces.push(Piece::Tmux(TmuxEvent::Entered));
                    self.control = Some(ControlParser::new());
                    bytes = rest;
                }
                Start::Partial(at) => {
                    self.held = bytes.split_off(at);
                    if !bytes.is_empty() {
                        pieces.push(Piece::Screen(bytes));
                    }
                    return pieces;
                }
                Start::None => {
                    if !bytes.is_empty() {
                        pieces.push(Piece::Screen(bytes));
                    }
                    return pieces;
                }
            }
        }
    }

    /// Output held back as a possible start of control mode, for the screen
    /// (the shell's output stopped).
    pub fn take_held(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.held)
    }

    /// The Connection dropped. Unless the same shell goes on afterwards (a
    /// Durable Terminal), the tmux client is gone with it, and so is tmux
    /// view.
    pub fn connection_lost(&mut self, same_shell: bool) -> Option<TmuxEvent> {
        if same_shell || self.control.take().is_none() {
            return None;
        }
        self.exit = None;
        Some(TmuxEvent::Left(TmuxLeft::ConnectionLost))
    }
}

enum Start {
    At(usize),
    /// The output ends with the first bytes of the start sequence.
    Partial(usize),
    None,
}

fn find_start(bytes: &[u8]) -> Start {
    let mut from = 0;
    while let Some(at) = bytes[from..]
        .iter()
        .position(|&b| b == 0x1b)
        .map(|i| i + from)
    {
        let rest = &bytes[at..];
        if rest.starts_with(CONTROL_MODE_START) {
            return Start::At(at);
        }
        if CONTROL_MODE_START.starts_with(rest) {
            return Start::Partial(at);
        }
        from = at + 1;
    }
    Start::None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn screen(pieces: &[Piece]) -> Vec<u8> {
        pieces
            .iter()
            .filter_map(|piece| match piece {
                Piece::Screen(bytes) => Some(bytes.clone()),
                Piece::Tmux(_) => None,
            })
            .collect::<Vec<_>>()
            .concat()
    }

    #[test]
    fn output_without_control_mode_is_all_screen() {
        let mut view = TmuxView::new();

        let pieces = view.feed(b"\x1b[1mhello\x1b[0m\r\n".to_vec());

        assert_eq!(pieces, [Piece::Screen(b"\x1b[1mhello\x1b[0m\r\n".to_vec())]);
        assert!(!view.is_active());
    }

    #[test]
    fn control_mode_is_in_tmux_view_from_its_start_to_its_end() {
        let mut view = TmuxView::new();

        let pieces =
            view.feed(b"$ tmux -CC\r\n\x1bP1000p%window-add @0\r\n%exit\r\n\x1b\\$ ".to_vec());

        assert_eq!(
            pieces,
            [
                Piece::Screen(b"$ tmux -CC\r\n".to_vec()),
                Piece::Tmux(TmuxEvent::Entered),
                Piece::Tmux(TmuxEvent::Control(ControlEvent::Notification(
                    Notification::WindowAdd {
                        window: WindowId(0)
                    }
                ))),
                Piece::Tmux(TmuxEvent::Left(TmuxLeft::Exited { message: None })),
                Piece::Screen(b"$ ".to_vec()),
            ]
        );
        assert!(!view.is_active());
    }

    #[test]
    fn a_start_split_across_chunks_is_found() {
        let mut view = TmuxView::new();

        let first = view.feed(b"$ \x1bP10".to_vec());
        let second = view.feed(b"00p%sessions-changed\n".to_vec());

        assert_eq!(first, [Piece::Screen(b"$ ".to_vec())]);
        assert_eq!(second[0], Piece::Tmux(TmuxEvent::Entered));
        assert!(view.is_active());
    }

    #[test]
    fn a_held_escape_that_is_not_the_start_goes_to_the_screen() {
        let mut view = TmuxView::new();

        let first = view.feed(b"a\x1b".to_vec());
        let second = view.feed(b"[0mb".to_vec());

        assert_eq!(screen(&first), b"a");
        assert_eq!(screen(&second), b"\x1b[0mb");
        assert!(view.take_held().is_empty());
    }

    #[test]
    fn a_pane_s_output_lines_in_a_row_come_as_one_event() {
        let mut view = TmuxView::new();
        view.feed(b"\x1bP1000p".to_vec());

        let pieces = view
            .feed(b"%output %1 a\\015\\012\n%output %1 b\n%output %2 c\n%output %1 d\n".to_vec());

        let output = |pane, data: &[u8]| {
            Piece::Tmux(TmuxEvent::Control(ControlEvent::Output {
                pane: PaneId(pane),
                data: data.to_vec(),
            }))
        };
        assert_eq!(
            pieces,
            [output(1, b"a\r\nb"), output(2, b"c"), output(1, b"d")]
        );
    }

    #[test]
    fn a_dropped_connection_leaves_tmux_view_unless_the_shell_goes_on() {
        let mut view = TmuxView::new();
        view.feed(b"\x1bP1000p".to_vec());

        assert_eq!(view.connection_lost(true), None);
        assert!(view.is_active());
        assert_eq!(
            view.connection_lost(false),
            Some(TmuxEvent::Left(TmuxLeft::ConnectionLost))
        );
        assert!(!view.is_active());
        assert_eq!(view.connection_lost(false), None);
    }
}
