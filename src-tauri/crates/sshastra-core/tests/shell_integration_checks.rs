//! What decides, before anything is typed, whether a new remote shell gets
//! the Shell integration hook: the login shell probe's answer and whether
//! the shell's first output left a full-screen program (tmux, screen) on.

use sshastra_core::terminal::{injection, LoginShell, MarkerCheck, ShellOutput, ShellScreen};
use sshastra_core::terminal::{ShellIntegrationEvent, ShellIntegrationStatus, TerminalEvent};

#[test]
fn a_shell_that_runs_the_probe_can_get_the_hook() {
    for answer in [
        "sshastra-shell;\nsshastra-free\n",
        "sshastra-shell;3.6.0\nsshastra-free\n",
        // An rc file that prints something first.
        "Welcome!\r\nsshastra-shell;\r\nsshastra-free\r\n",
    ] {
        assert_eq!(
            LoginShell::from_probe(answer.as_bytes()),
            LoginShell::Usable,
            "{answer:?}"
        );
    }
}

#[test]
fn a_restricted_shell_cannot_change_directory() {
    assert_eq!(
        LoginShell::from_probe(b"sshastra-shell;\n"),
        LoginShell::Restricted
    );
}

#[test]
fn anything_else_is_not_a_shell_the_hook_supports() {
    for answer in [
        "",
        "% Invalid input\n",
        "BASH_VERSION: Undefined variable.\n",
        // fish before 3.0 cannot parse the probe; one that did is still too old.
        "sshastra-shell;2.7.1\nsshastra-free\n",
        "sshastra-free\n",
    ] {
        assert_eq!(
            LoginShell::from_probe(answer.as_bytes()),
            LoginShell::Unsupported,
            "{answer:?}"
        );
    }
}

#[test]
fn the_probe_is_one_line_every_supported_shell_reads() {
    assert!(!LoginShell::PROBE.contains('\n'));
    assert!(LoginShell::PROBE.contains("cd /"));
}

#[test]
fn a_plain_prompt_is_a_shell_screen() {
    let mut screen = ShellScreen::default();
    screen.feed(b"Last login: today\r\n\x1b[1mtester@host:~$ \x1b[0m");
    assert!(!screen.full_screen());
}

#[test]
fn tmux_or_screen_drawing_its_window_is_a_full_screen_program() {
    for start in [
        &b"\x1b[?1049h\x1b[H\x1b[2J"[..],
        b"\x1b[?1047h",
        b"\x1b[?47h",
        b"\x1b[?1;1049h",
        b"\x1b[?25l\x1b[?1049;1h",
    ] {
        let mut screen = ShellScreen::default();
        screen.feed(start);
        assert!(screen.full_screen(), "{start:?}");
    }
}

#[test]
fn a_full_screen_program_that_ended_leaves_a_shell_screen() {
    let mut screen = ShellScreen::default();
    screen.feed(b"\x1b[?1049hmenu\x1b[?1049l$ ");
    assert!(!screen.full_screen());
}

#[test]
fn the_switch_is_found_however_the_output_is_cut() {
    let bytes = b"motd\r\n\x1b[?1049h\x1b[H";
    for cut in 0..bytes.len() {
        let mut screen = ShellScreen::default();
        screen.feed(&bytes[..cut]);
        screen.feed(&bytes[cut..]);
        assert!(screen.full_screen(), "cut at {cut}");
    }
}

#[test]
fn the_hooks_multiplexer_answer_reports_why() {
    let mut out = ShellOutput::default();
    out.install_hook();
    let shown = out.feed(b"echoed\x1b]6973;multiplexer\x07$ ");
    assert_eq!(shown.output, b"\r\x1b[K$ ");
    assert_eq!(
        shown.events,
        [TerminalEvent::ShellIntegration(
            ShellIntegrationEvent::Availability {
                status: ShellIntegrationStatus::Multiplexer
            }
        )]
    );
    assert!(!out.is_integrated());
}

#[test]
fn the_hook_checks_for_tmux_and_screen_in_every_shell() {
    let line = injection(&MarkerCheck::random());
    assert_eq!(line.matches("$TMUX$STY").count(), 4, "{line}");
}
