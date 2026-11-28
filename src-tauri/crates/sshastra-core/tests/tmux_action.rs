//! What the app asks of tmux in tmux view, as the command lines tmux gets:
//! targets are the ids tmux reported, and a window's new name reaches tmux
//! as one literal argument whatever it holds.

use serde_json::json;
use sshastra_core::terminal::tmux::TmuxAction;

fn line(action: serde_json::Value) -> String {
    serde_json::from_value::<TmuxAction>(action)
        .unwrap()
        .command_line()
}

#[test]
fn each_action_is_one_tmux_command_on_the_ids_tmux_reported() {
    assert_eq!(
        line(json!({ "type": "splitPane", "pane": 3, "orientation": "horizontal" })),
        "split-window -h -t %3 -c \"#{pane_current_path}\""
    );
    assert_eq!(
        line(json!({ "type": "splitPane", "pane": 3, "orientation": "vertical" })),
        "split-window -v -t %3 -c \"#{pane_current_path}\""
    );
    assert_eq!(
        line(json!({ "type": "killPane", "pane": 3 })),
        "kill-pane -t %3"
    );
    assert_eq!(
        line(json!({ "type": "killWindow", "window": 2 })),
        "kill-window -t @2"
    );
    assert_eq!(
        line(json!({ "type": "selectPane", "pane": 4 })),
        "select-pane -t %4"
    );
    assert_eq!(
        line(json!({ "type": "selectWindow", "window": 2 })),
        "select-window -t @2"
    );
    assert_eq!(
        line(json!({ "type": "resizePane", "pane": 4, "direction": "left", "cells": 6 })),
        "resize-pane -t %4 -L 6"
    );
    assert_eq!(
        line(json!({ "type": "resizePaneTo", "pane": 4, "cols": 40, "rows": null })),
        "resize-pane -t %4 -x 40"
    );
    assert_eq!(
        line(json!({ "type": "resizePaneTo", "pane": 4, "rows": 12 })),
        "resize-pane -t %4 -y 12"
    );
    assert_eq!(
        line(json!({ "type": "swapPane", "source": 4, "target": 5 })),
        "swap-pane -d -s %4 -t %5"
    );
    assert_eq!(
        line(json!({ "type": "movePane", "source": 4, "target": 5, "side": "up" })),
        "move-pane -v -b -s %4 -t %5"
    );
    assert_eq!(
        line(json!({ "type": "movePane", "source": 4, "target": 5, "side": "right" })),
        "move-pane -h -s %4 -t %5"
    );
    assert_eq!(
        line(json!({ "type": "refreshClient", "cols": 120, "rows": 40 })),
        "refresh-client -C 120x40"
    );
}

#[test]
fn a_new_window_name_is_one_literal_argument() {
    assert_eq!(
        line(json!({ "type": "renameWindow", "window": 1, "name": "logs" })),
        "rename-window -t @1 -- 'logs'"
    );
    // No format, no second command, no line break, no option.
    assert_eq!(
        line(
            json!({ "type": "renameWindow", "window": 1, "name": "it's #{pane_id}; kill-server\nx" })
        ),
        "rename-window -t @1 -- 'it'\"'\"'s ##{pane_id}; kill-server x'"
    );
    assert_eq!(
        line(json!({ "type": "renameWindow", "window": 1, "name": "-x $HOME \\ ~" })),
        "rename-window -t @1 -- '-x $HOME \\ ~'"
    );
    // A blank name gives naming back to tmux.
    assert_eq!(
        line(json!({ "type": "renameWindow", "window": 1, "name": " \t" })),
        "set-window-option -t @1 automatic-rename on"
    );
}

#[test]
fn ids_and_sizes_that_are_not_numbers_are_refused() {
    for action in [
        json!({ "type": "killPane", "pane": "3; kill-server" }),
        json!({ "type": "refreshClient", "cols": "80", "rows": 24 }),
        json!({ "type": "runShell", "command": "true" }),
    ] {
        assert!(serde_json::from_value::<TmuxAction>(action).is_err());
    }
}
