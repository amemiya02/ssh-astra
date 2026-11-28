//! What the app asks tmux to do in tmux view, as tmux command lines. Every
//! target is a window or pane id that tmux reported; the one free text, a
//! window's new name, is quoted so that tmux reads it as one literal
//! argument (no format, no second command, no option).

use std::fmt::Write as _;

use serde::Deserialize;

use super::{PaneId, WindowId};

/// How a split places the new pane: beside (`horizontal`, tmux's `-h`) or
/// below (`vertical`, tmux's `-v`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SplitOrientation {
    Horizontal,
    Vertical,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Direction {
    Left,
    Right,
    Up,
    Down,
}

/// One thing done to tmux's windows and panes, or to the size of the app's
/// tmux client. The JSON shape is the `terminal_tmux_action` argument.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TmuxAction {
    /// A new pane beside or below `pane`, in that pane's directory.
    SplitPane {
        pane: PaneId,
        orientation: SplitOrientation,
    },
    KillPane {
        pane: PaneId,
    },
    KillWindow {
        window: WindowId,
    },
    /// An empty (or blank) name gives the naming back to tmux.
    RenameWindow {
        window: WindowId,
        name: String,
    },
    SelectPane {
        pane: PaneId,
    },
    SelectWindow {
        window: WindowId,
    },
    /// Moves the edge of `pane` on that side by `cells` (tmux's
    /// `resize-pane -L/-R/-U/-D`).
    ResizePane {
        pane: PaneId,
        direction: Direction,
        cells: u16,
    },
    /// Sets the width and/or height of `pane` (tmux's `resize-pane -x/-y`).
    ResizePaneTo {
        pane: PaneId,
        cols: Option<u16>,
        rows: Option<u16>,
    },
    /// The two panes trade places; the active pane stays the same pane.
    SwapPane {
        source: PaneId,
        target: PaneId,
    },
    /// `source` leaves its place and goes beside `target` on `side`.
    MovePane {
        source: PaneId,
        target: PaneId,
        side: Direction,
    },
    /// The size of the app's tmux client, which tmux gives its windows.
    RefreshClient {
        cols: u16,
        rows: u16,
    },
}

impl TmuxAction {
    /// The tmux command line, without its newline.
    pub fn command_line(&self) -> String {
        match self {
            Self::SplitPane { pane, orientation } => {
                let flag = match orientation {
                    SplitOrientation::Horizontal => "-h",
                    SplitOrientation::Vertical => "-v",
                };
                format!(
                    "split-window {flag} -t {} -c \"#{{pane_current_path}}\"",
                    pane_target(*pane)
                )
            }
            Self::KillPane { pane } => format!("kill-pane -t {}", pane_target(*pane)),
            Self::KillWindow { window } => format!("kill-window -t {}", window_target(*window)),
            Self::RenameWindow { window, name } => {
                let name = literal(name);
                if name.trim().is_empty() {
                    format!(
                        "set-window-option -t {} automatic-rename on",
                        window_target(*window)
                    )
                } else {
                    format!(
                        "rename-window -t {} -- {}",
                        window_target(*window),
                        quote(&name.replace('#', "##"))
                    )
                }
            }
            Self::SelectPane { pane } => format!("select-pane -t {}", pane_target(*pane)),
            Self::SelectWindow { window } => {
                format!("select-window -t {}", window_target(*window))
            }
            Self::ResizePane {
                pane,
                direction,
                cells,
            } => {
                let flag = match direction {
                    Direction::Left => "-L",
                    Direction::Right => "-R",
                    Direction::Up => "-U",
                    Direction::Down => "-D",
                };
                format!(
                    "resize-pane -t {} {flag} {}",
                    pane_target(*pane),
                    (*cells).max(1)
                )
            }
            Self::ResizePaneTo { pane, cols, rows } => {
                let mut line = format!("resize-pane -t {}", pane_target(*pane));
                if let Some(cols) = cols {
                    let _ = write!(line, " -x {}", (*cols).max(1));
                }
                if let Some(rows) = rows {
                    let _ = write!(line, " -y {}", (*rows).max(1));
                }
                line
            }
            Self::SwapPane { source, target } => format!(
                "swap-pane -d -s {} -t {}",
                pane_target(*source),
                pane_target(*target)
            ),
            Self::MovePane {
                source,
                target,
                side,
            } => {
                let flags = match side {
                    Direction::Left => "-h -b",
                    Direction::Right => "-h",
                    Direction::Up => "-v -b",
                    Direction::Down => "-v",
                };
                format!(
                    "move-pane {flags} -s {} -t {}",
                    pane_target(*source),
                    pane_target(*target)
                )
            }
            Self::RefreshClient { cols, rows } => {
                format!("refresh-client -C {}x{}", (*cols).max(1), (*rows).max(1))
            }
        }
    }
}

fn pane_target(pane: PaneId) -> String {
    format!("%{}", pane.0)
}

fn window_target(window: WindowId) -> String {
    format!("@{}", window.0)
}

/// `text` without control characters (a line break would end the command).
fn literal(text: &str) -> String {
    text.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}

/// One argument tmux takes as written: single quotes keep `\`, `$`, `~`,
/// `;` and spaces literal, and a quote inside closes them for a
/// double-quoted `'`.
fn quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\"'\"'"))
}
