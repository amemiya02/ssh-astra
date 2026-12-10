//! Finding the line a transfer program prints to start a transfer.
//!
//! `tsz` / `trz` print `::TRZSZ:TRANSFER:<mode>:<version>[:<id>][:<port>]`
//! on a line of its own (after a cursor save, which stays on the screen).
//! The line itself never reaches the screen; output before it does, and
//! output after it belongs to the transfer.
//!
//! Inside tmux a pane's output is drawn again by tmux, so the same trigger
//! may arrive twice (its id tells); in tmux control mode (`tmux -CC`) it
//! arrives escaped inside a `%output` line, and the program could only be
//! answered through tmux commands, so such lines are left as they are.

use std::collections::VecDeque;
use std::sync::LazyLock;

use regex::bytes::Regex;

const MARKER: &[u8] = b"::TRZSZ:TRANSFER:";
/// The longest trigger line held back while its end has not arrived.
const MAX_TRIGGER_LINE: usize = 256;
/// Output already shown that is searched again with the next chunk, so a
/// marker split across chunks is still found.
const TAIL: usize = MARKER.len() - 1;
/// Transfer ids remembered, so a trigger drawn again (by tmux redrawing a
/// pane) does not start a second transfer.
const REMEMBERED_IDS: usize = 100;
/// How much of the start of a line is kept to tell a tmux control mode line.
const LINE_START: usize = 24;

static TRIGGER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^::TRZSZ:TRANSFER:([SRDF]):(\d+\.\d+\.\d+)(?::(\d+))?(?::(\d+))?").unwrap()
});

/// Which side sends the files.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Mode {
    /// `tsz`: the Host sends, this app saves (a download).
    Send,
    /// `trz`: the Host receives files.
    Receive,
    /// `trz -d`: the Host receives folders.
    ReceiveDirectory,
    /// The Host receives files it names itself.
    ReceiveNamed,
}

/// A transfer program asking to start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Trigger {
    pub mode: Mode,
    /// The program's version, `major.minor.patch`.
    pub version: String,
}

/// What a chunk of output turned out to be.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Detected {
    /// Output for the screen.
    Plain(Vec<u8>),
    /// A transfer starts: `before` is for the screen, `after` for the
    /// transfer.
    Trigger {
        before: Vec<u8>,
        trigger: Trigger,
        after: Vec<u8>,
    },
}

#[derive(Default)]
pub(crate) struct Detector {
    /// The end of the output shown last, searched again with the next chunk.
    tail: Vec<u8>,
    /// A line with the marker whose end has not arrived yet, from the
    /// marker on. Its first `held_shown` bytes are already on the screen
    /// (they came in the chunk before the marker was complete).
    held: Vec<u8>,
    held_shown: usize,
    /// The start of the line shown last (at most [`LINE_START`] bytes).
    line: Vec<u8>,
    ids: VecDeque<String>,
}

impl Detector {
    /// Looks for a trigger in the next chunk of screen output.
    pub(crate) fn feed(&mut self, bytes: Vec<u8>) -> Detected {
        // Fast zero-copy path: when nothing is held and `MARKER` cannot appear in `tail + bytes`,
        // avoid allocating/concatenating/splitting the chunk at all.
        if self.held.is_empty() && find(&bytes, MARKER).is_none() {
            let boundary_hit = if !self.tail.is_empty() && !bytes.is_empty() {
                let take = bytes.len().min(MARKER.len() - 1);
                let mut bridge = [0u8; 32];
                let tlen = self.tail.len();
                bridge[..tlen].copy_from_slice(&self.tail);
                bridge[tlen..tlen + take].copy_from_slice(&bytes[..take]);
                find(&bridge[..tlen + take], MARKER).is_some()
            } else {
                false
            };
            if !boundary_hit {
                self.remember_tail(&bytes);
                return Detected::Plain(bytes);
            }
        }
        // Bytes before `shown` were shown already: searched, never shown again.
        let (mut search, shown) = if self.held.is_empty() {
            let shown = self.tail.len();
            (std::mem::take(&mut self.tail), shown)
        } else {
            (std::mem::take(&mut self.held), self.held_shown)
        };
        search.extend_from_slice(&bytes);
        let unshown = |search: &[u8], at: usize| search[shown.min(at)..at].to_vec();
        let mut from = 0;
        while let Some(at) = find(&search[from..], MARKER).map(|i| i + from) {
            if self.in_control_mode_line(&search[shown.min(at)..at]) {
                from = at + MARKER.len();
                continue;
            }
            let Some(newline) = search[at..].iter().position(|&b| b == b'\n') else {
                if search.len() - at > MAX_TRIGGER_LINE {
                    from = at + MARKER.len();
                    continue;
                }
                let before = unshown(&search, at);
                self.remember_tail(&before);
                self.held = search.split_off(at);
                self.held_shown = shown.saturating_sub(at);
                return Detected::Plain(before);
            };
            let end = at + newline;
            if let Some(trigger) = self.parse(&search[at..end], &search[end + 1..]) {
                self.tail.clear();
                self.line.clear();
                return Detected::Trigger {
                    before: unshown(&search, at),
                    trigger,
                    after: search[end + 1..].to_vec(),
                };
            }
            from = at + MARKER.len();
        }
        let output = search.split_off(shown);
        self.remember_tail(&output);
        Detected::Plain(output)
    }

    /// Output passed on without looking for triggers (replayed output):
    /// still searched together with the next chunk.
    pub(crate) fn pass(&mut self, bytes: &[u8]) {
        self.remember_tail(bytes);
    }

    /// A held trigger line that never ended, for the screen.
    pub(crate) fn take_held(&mut self) -> Vec<u8> {
        let mut held = std::mem::take(&mut self.held);
        let held = held.split_off(self.held_shown.min(held.len()));
        self.held_shown = 0;
        self.remember_tail(&held);
        held
    }

    /// Whether the marker after `unshown` (output on the same chunk not
    /// shown yet) sits on a tmux control mode `%output` line.
    fn in_control_mode_line(&self, unshown: &[u8]) -> bool {
        let line = match unshown.iter().rposition(|&b| b == b'\n') {
            Some(newline) => unshown[newline + 1..].to_vec(),
            None => [&self.line[..], unshown].concat(),
        };
        crate::terminal::tmux::is_pane_output_line(&line)
    }

    fn remember_tail(&mut self, shown: &[u8]) {
        match shown.iter().rposition(|&b| b == b'\n') {
            Some(newline) => {
                let start = &shown[newline + 1..];
                self.line.clear();
                self.line
                    .extend_from_slice(&start[..start.len().min(LINE_START)]);
            }
            None => {
                let room = LINE_START.saturating_sub(self.line.len());
                self.line.extend_from_slice(&shown[..shown.len().min(room)]);
            }
        }
        if shown.len() >= TAIL {
            self.tail.clear();
            self.tail.extend_from_slice(&shown[shown.len() - TAIL..]);
        } else {
            self.tail.extend_from_slice(shown);
            let extra = self.tail.len().saturating_sub(TAIL);
            self.tail.drain(..extra);
        }
    }

    fn parse(&mut self, line: &[u8], rest: &[u8]) -> Option<Trigger> {
        let found = TRIGGER.captures(line)?;
        // The same line followed by a transfer's own messages is old output
        // shown again (a log printed with `cat`), not a program waiting.
        let later = [line.get(40..).unwrap_or_default(), rest].concat();
        let replayed = [
            &b"#CFG:"[..],
            b"Saved",
            b"Cancelled",
            b"Stopped",
            b"Interrupted",
        ]
        .iter()
        .any(|word| find(&later, word).is_some());
        if replayed {
            return None;
        }
        let id = found
            .get(3)
            .map(|id| String::from_utf8_lossy(id.as_bytes()).into_owned());
        if let Some(id) = id.filter(|id| repeatable(id)) {
            if self.ids.contains(&id) {
                return None;
            }
            if self.ids.len() == REMEMBERED_IDS {
                self.ids.pop_front();
            }
            self.ids.push_back(id);
        }
        let mode = match found[1][0] {
            b'S' => Mode::Send,
            b'R' => Mode::Receive,
            b'D' => Mode::ReceiveDirectory,
            _ => Mode::ReceiveNamed,
        };
        Some(Trigger {
            mode,
            version: String::from_utf8_lossy(&found[2]).into_owned(),
        })
    }
}

/// Ids a program can print again for the same transfer (inside tmux; a
/// plain shell's ids end in `00` and are printed once).
fn repeatable(id: &str) -> bool {
    id.len() > 6 && !(id.len() == 13 && id.ends_with("00"))
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    const LINE: &[u8] = b"::TRZSZ:TRANSFER:S:1.2.0:1764380000000:0\r\n";

    fn trigger() -> Trigger {
        Trigger {
            mode: Mode::Send,
            version: "1.2.0".into(),
        }
    }

    #[test]
    fn output_without_a_trigger_passes_unchanged() {
        let mut detector = Detector::default();
        let chunk = b"total 0\r\n::TRZSZ is a word\r\n$ ".to_vec();
        assert_eq!(detector.feed(chunk.clone()), Detected::Plain(chunk));
    }

    #[test]
    fn the_trigger_line_is_hidden_and_what_follows_goes_to_the_transfer() {
        let mut detector = Detector::default();
        let chunk = [&b"$ tsz a\r\n\x1b[s"[..], LINE, b"early\n"].concat();
        assert_eq!(
            detector.feed(chunk),
            Detected::Trigger {
                before: b"$ tsz a\r\n\x1b[s".to_vec(),
                trigger: trigger(),
                after: b"early\n".to_vec(),
            }
        );
    }

    #[test]
    fn a_trigger_split_at_any_byte_is_found() {
        let output = [&b"$ tsz a\r\n\x1b[s"[..], LINE].concat();
        for split in 1..output.len() {
            let mut detector = Detector::default();
            let mut screen = Vec::new();
            let mut found = None;
            for chunk in [&output[..split], &output[split..]] {
                match detector.feed(chunk.to_vec()) {
                    Detected::Plain(bytes) => screen.extend(bytes),
                    Detected::Trigger {
                        before, trigger, ..
                    } => {
                        screen.extend(before);
                        found = Some(trigger);
                    }
                }
            }
            assert_eq!(found, Some(trigger()), "split at {split}");
            // A marker split before its last byte shows its first part,
            // which the program erases when it ends; never more.
            let before = b"$ tsz a\r\n\x1b[s".len();
            let shown = if split > before && split < before + MARKER.len() {
                split
            } else {
                before
            };
            assert_eq!(screen, &output[..shown], "split at {split}");
        }
    }

    #[test]
    fn a_trigger_shown_again_with_its_result_does_not_start_a_transfer() {
        let mut detector = Detector::default();
        let chunk = [LINE, b"Saved 1 file to /tmp\r\n"].concat();
        assert_eq!(detector.feed(chunk.clone()), Detected::Plain(chunk));
    }

    #[test]
    fn a_redrawn_trigger_with_the_same_id_starts_one_transfer() {
        let line = b"::TRZSZ:TRANSFER:S:1.2.0:1764380000020:0\r\n".to_vec();
        let mut detector = Detector::default();
        assert!(matches!(
            detector.feed(line.clone()),
            Detected::Trigger { .. }
        ));
        assert_eq!(detector.feed(line.clone()), Detected::Plain(line));
    }

    #[test]
    fn a_trigger_in_tmux_control_mode_output_is_shown_as_it_is() {
        // tmux -CC sends a pane's output as `%output` lines, control
        // characters escaped; input would have to go back as tmux commands.
        let lines: [&[u8]; 2] = [
            b"%output %1 \\0337\\007::TRZSZ:TRANSFER:S:1.2.0:1764380000020:0\\015\\012\n",
            b"%extended-output %1 25 : ::TRZSZ:TRANSFER:R:1.2.0:1764380000120:0\\015\\012\n",
        ];
        for line in lines {
            for split in [0, 3, 12, line.len() - 1] {
                let mut detector = Detector::default();
                let start = b"%begin 1 2 0\n%end 1 2 0\n".to_vec();
                let mut screen = Vec::new();
                for chunk in [start, line[..split].to_vec(), line[split..].to_vec()] {
                    match detector.feed(chunk) {
                        Detected::Plain(bytes) => screen.extend(bytes),
                        found => panic!("{found:?} at {split}"),
                    }
                }
                assert!(screen.ends_with(line), "split at {split}");
            }
        }
    }

    #[test]
    fn an_unfinished_line_with_the_marker_is_held_until_it_ends() {
        let mut detector = Detector::default();
        assert_eq!(
            detector.feed(b"x ::TRZSZ:TRANSFER: no".to_vec()),
            Detected::Plain(b"x ".to_vec())
        );
        assert_eq!(
            detector.feed(b"t a trigger\r\n".to_vec()),
            Detected::Plain(b"::TRZSZ:TRANSFER: not a trigger\r\n".to_vec())
        );
        assert_eq!(
            detector.feed(b"x ::TRZSZ:TRANSFER:".to_vec()),
            Detected::Plain(b"x ".to_vec())
        );
        assert_eq!(detector.take_held(), b"::TRZSZ:TRANSFER:".to_vec());
    }
}
