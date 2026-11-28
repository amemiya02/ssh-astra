//! A tmux pane's screen and history as tmux holds them, fetched when tmux
//! view first shows the pane (attaching to a session that already ran).
//!
//! The fetch is five commands sent together, which tmux runs one after the
//! other without reading panes in between: pause this client's output of
//! the pane (tmux drops what it had queued), read the pane's state, capture
//! its history and screen, capture the normal screen kept while a program
//! uses the alternate one, and continue (tmux goes on from what the pane
//! prints next). So the capture holds every byte of output tmux sent before
//! it, and the output after it is new: [`super::client::TmuxClient`] drops
//! the pane's output in between.

use super::PaneId;

/// Most history lines fetched per pane, however much tmux keeps.
pub const HISTORY_LINES: u32 = 5_000;
/// Most bytes drawn for one pane; older history lines are left out first.
pub const HISTORY_BYTES: usize = 2 * 1024 * 1024;

/// One step of a fetch, in the order of [`commands`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Step {
    Pause,
    State,
    Capture,
    Saved,
    Continue,
}

/// The commands of a fetch of `pane`, with their steps.
pub(crate) fn commands(pane: PaneId) -> [(Step, String); 5] {
    let PaneId(pane) = pane;
    [
        (Step::Pause, format!("refresh-client -A '%{pane}:pause'")),
        (
            Step::State,
            format!(
                "display-message -p -t %{pane} '#{{alternate_on}} #{{cursor_x}} #{{cursor_y}} \
                 #{{pane_height}} #{{cursor_flag}} #{{keypad_cursor_flag}}'"
            ),
        ),
        (
            Step::Capture,
            format!("capture-pane -p -e -q -S -{HISTORY_LINES} -t %{pane}"),
        ),
        (Step::Saved, format!("capture-pane -p -e -q -a -t %{pane}")),
        (
            Step::Continue,
            format!("refresh-client -A '%{pane}:continue'"),
        ),
    ]
}

/// What a pane's terminal is doing besides its cells.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PaneState {
    alternate: bool,
    cursor_x: u32,
    cursor_y: u32,
    height: usize,
    cursor_visible: bool,
    cursor_keys: bool,
}

impl PaneState {
    /// Reads the reply to the [`Step::State`] command.
    pub(crate) fn parse(line: &str) -> Option<Self> {
        let words: Vec<_> = line.split(' ').collect();
        let [alternate, x, y, height, visible, keys] = words[..] else {
            return None;
        };
        Some(Self {
            alternate: alternate == "1",
            cursor_x: x.parse().ok()?,
            cursor_y: y.parse().ok()?,
            height: height.parse().ok()?,
            cursor_visible: visible != "0",
            cursor_keys: keys == "1",
        })
    }
}

/// What draws the pane as tmux has it on a terminal of its size, from a
/// full reset: the history, the screen, the alternate screen if a program
/// uses it, the cursor and its modes. `capture` is the history and the
/// current screen (the alternate one, if in use), `saved` the normal screen
/// kept meanwhile.
pub(crate) fn draw(state: &PaneState, capture: &[String], saved: &[String]) -> Vec<u8> {
    let height = state.height.max(1);
    let (history, current) = capture.split_at(capture.len().saturating_sub(height));
    let current = screen_lines(current, height);
    let normal = if state.alternate {
        screen_lines(saved, height)
    } else {
        current.clone()
    };
    let size = |lines: &[&str]| lines.iter().map(|line| line.len() + 2).sum::<usize>();
    let mut budget = HISTORY_BYTES
        .saturating_sub(size(&normal) + if state.alternate { size(&current) } else { 0 });
    let kept = history
        .iter()
        .rev()
        .take_while(|line| {
            let fits = line.len() + 2 <= budget;
            budget = budget.saturating_sub(line.len() + 2);
            fits
        })
        .count();
    let history = &history[history.len() - kept..];

    let mut out = b"\x1bc".to_vec();
    let lines = history.iter().map(String::as_str).chain(normal);
    out.extend_from_slice(lines.collect::<Vec<_>>().join("\r\n").as_bytes());
    if state.alternate {
        out.extend_from_slice(b"\x1b[?1049h\x1b[H");
        out.extend_from_slice(current.join("\r\n").as_bytes());
    }
    out.extend_from_slice(
        format!("\x1b[0m\x1b[{};{}H", state.cursor_y + 1, state.cursor_x + 1).as_bytes(),
    );
    if !state.cursor_visible {
        out.extend_from_slice(b"\x1b[?25l");
    }
    if state.cursor_keys {
        out.extend_from_slice(b"\x1b[?1h");
    }
    out
}

/// A screen's `height` lines, blank ones added below.
fn screen_lines(lines: &[String], height: usize) -> Vec<&str> {
    let mut lines: Vec<&str> = lines.iter().map(String::as_str).take(height).collect();
    lines.resize(height, "");
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(text: &[&str]) -> Vec<String> {
        text.iter().map(|&line| line.to_owned()).collect()
    }

    fn state(alternate: bool) -> PaneState {
        PaneState::parse(&format!("{} 4 1 3 1 0", u8::from(alternate))).unwrap()
    }

    #[test]
    fn reads_a_panes_state() {
        assert_eq!(
            PaneState::parse("1 15 0 24 0 1"),
            Some(PaneState {
                alternate: true,
                cursor_x: 15,
                cursor_y: 0,
                height: 24,
                cursor_visible: false,
                cursor_keys: true,
            })
        );
        assert_eq!(PaneState::parse("1 15 0"), None);
    }

    #[test]
    fn draws_history_then_screen_then_the_cursor() {
        let drawn = draw(
            &state(false),
            &lines(&["old", "\x1b[31mred", "$ ls", "a b", ""]),
            &lines(&[""]),
        );
        assert_eq!(
            String::from_utf8(drawn).unwrap(),
            "\x1bcold\r\n\x1b[31mred\r\n$ ls\r\na b\r\n\x1b[0m\x1b[2;5H"
        );
    }

    #[test]
    fn a_program_on_the_alternate_screen_is_drawn_over_the_normal_one() {
        let drawn = draw(
            &state(true),
            &lines(&["old", "vim 1", "vim 2", "vim 3"]),
            &lines(&["$ vim"]),
        );
        assert_eq!(
            String::from_utf8(drawn).unwrap(),
            "\x1bcold\r\n$ vim\r\n\r\n\x1b[?1049h\x1b[Hvim 1\r\nvim 2\r\nvim 3\x1b[0m\x1b[2;5H"
        );
    }

    #[test]
    fn a_hidden_cursor_and_application_cursor_keys_stay_so() {
        let state = PaneState::parse("0 0 0 1 0 1").unwrap();
        let drawn = draw(&state, &lines(&["$"]), &[]);
        assert!(drawn.ends_with(b"\x1b[1;1H\x1b[?25l\x1b[?1h"));
    }

    #[test]
    fn history_beyond_the_byte_limit_leaves_out_the_oldest_lines() {
        let long = "x".repeat(1024);
        let mut capture: Vec<String> = (0..3000).map(|n| format!("{n:04}{long}")).collect();
        capture.extend(lines(&["$", "", ""]));
        let drawn = draw(&state(false), &capture, &[]);

        assert!(drawn.len() <= HISTORY_BYTES + 64, "{}", drawn.len());
        let text = String::from_utf8(drawn).unwrap();
        assert!(text.contains("2999x") && !text.contains("0000x"));
        // The newest history line sits right above the screen.
        assert!(text.contains(&format!("2999{long}\r\n$\r\n")));
    }
}
