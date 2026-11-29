//! Idle keepalive's hidden empty line: the shell output it causes (the
//! newline, the repeated prompt and its markers) never reaches the screen
//! or the events, and anything else the shell does is shown as usual.

use sshastra_core::terminal::{ShellIntegrationEvent, ShellOutput, TerminalEvent};

/// A `ShellOutput` whose hook is ready and shows a prompt; returns it and
/// the hook's check value.
fn ready_shell() -> (ShellOutput, String) {
    let mut output = ShellOutput::default();
    let line = output.install_hook();
    let check = line
        .split("__sshastra_check=")
        .nth(1)
        .unwrap()
        .chars()
        .take(32)
        .collect::<String>();
    output.feed(b"\x1b]6973;ready\x07");
    let shown = output.feed(prompt(&check).as_bytes());
    assert!(matches!(
        shown.events.as_slice(),
        [
            TerminalEvent::Cwd(_),
            TerminalEvent::ShellIntegration(ShellIntegrationEvent::PromptStart { .. })
        ]
    ));
    (output, check)
}

/// What the hook prints for a prompt: the directory, the prompt marker, the
/// prompt itself and the input marker.
fn prompt(check: &str) -> String {
    format!("\x1b]7;file://h/home/t\x07\x1b]6973;prompt;{check}\x07t@h:~$ \x1b]6973;input\x07")
}

#[test]
fn the_repeated_prompt_is_hidden_and_reports_nothing() {
    let (mut output, check) = ready_shell();
    output.hide_keepalive();
    assert!(output.is_keepalive_hiding());

    let reply = format!("\r\n{}", prompt(&check));
    // However the output is cut.
    let (first, second) = reply.as_bytes().split_at(9);
    let shown = output.feed(first);
    assert!(shown.output.is_empty() && shown.events.is_empty());
    let shown = output.feed(second);
    assert!(shown.output.is_empty(), "{:?}", shown.output);
    assert!(shown.events.is_empty(), "{:?}", shown.events);
    assert!(!output.is_keepalive_hiding());

    // What comes after it is the shell's as usual; the prompt count goes on
    // from the prompt the screen shows.
    let shown = output.feed(format!("ls\r\n{}", prompt(&check)).as_bytes());
    assert!(String::from_utf8_lossy(&shown.output).starts_with("ls\r\n"));
    assert!(shown.events.contains(&TerminalEvent::ShellIntegration(
        ShellIntegrationEvent::PromptStart { prompt_id: 2 }
    )));
}

#[test]
fn output_after_the_prompt_in_the_same_chunk_is_shown() {
    let (mut output, check) = ready_shell();
    output.hide_keepalive();
    let shown = output.feed(format!("\r\n{}echo hi", prompt(&check)).as_bytes());
    assert_eq!(shown.output, b"echo hi");
    assert!(!output.is_keepalive_hiding());
}

#[test]
fn a_prompt_without_the_check_value_does_not_end_the_hiding() {
    let (mut output, _) = ready_shell();
    output.hide_keepalive();
    let shown = output.feed(prompt("forged").as_bytes());
    assert!(shown.output.is_empty());
    assert!(output.is_keepalive_hiding());
}

#[test]
fn a_command_that_runs_after_all_shows_everything() {
    let (mut output, check) = ready_shell();
    output.hide_keepalive();
    let shown = output.feed(format!("x\r\n\x1b]6973;start;1;{check};x\x07oops").as_bytes());
    let text = String::from_utf8_lossy(&shown.output);
    assert!(
        text.starts_with("x\r\n") && text.ends_with("oops"),
        "{text:?}"
    );
    assert!(!text.contains(&check));
    assert!(!output.is_keepalive_hiding());
    assert!(matches!(
        shown.events.as_slice(),
        [TerminalEvent::ShellIntegration(
            ShellIntegrationEvent::CommandStart { .. }
        )]
    ));
}

#[test]
fn hidden_output_is_shown_when_the_prompt_never_comes() {
    let (mut output, check) = ready_shell();
    output.hide_keepalive();
    output.feed(format!("\r\nstrange {check}").as_bytes());
    let held = output.end_keepalive();
    let text = String::from_utf8_lossy(&held);
    assert!(text.starts_with("\r\nstrange "), "{text:?}");
    assert!(!text.contains(&check));
    assert!(!output.is_keepalive_hiding());
}

mod timing {
    use std::time::{Duration, Instant};

    use sshastra_core::terminal::{IdleKeepalive, KeepaliveHold};

    const INTERVAL: Duration = Duration::from_secs(60);

    fn at_prompt(now: Instant) -> IdleKeepalive {
        let mut keepalive = IdleKeepalive::new(INTERVAL, now);
        keepalive.screen(b"Last login: today\r\n\x1b[1;32mt@h\x1b[0m:~$ ");
        keepalive
    }

    #[test]
    fn an_idle_empty_prompt_gets_a_keepalive_once_the_interval_is_quiet() {
        let start = Instant::now();
        let mut keepalive = at_prompt(start);
        assert_eq!(keepalive.hold(true), None);
        assert_eq!(keepalive.due(true), Some(start + INTERVAL));

        // Activity starts the wait again, and so does sending one.
        let later = start + Duration::from_secs(10);
        keepalive.activity(later);
        assert_eq!(keepalive.due(true), Some(later + INTERVAL));
        let sent = later + INTERVAL;
        keepalive.sent(sent);
        assert_eq!(keepalive.due(true), Some(sent + INTERVAL));
    }

    #[test]
    fn uncommitted_input_holds_it_back() {
        let keepalive = at_prompt(Instant::now());
        // The shell is not at an idle prompt once anything was typed there.
        assert_eq!(keepalive.hold(false), Some(KeepaliveHold::NotIdle));
        assert_eq!(keepalive.due(false), None);
    }

    #[test]
    fn the_alternate_screen_holds_it_back() {
        let mut keepalive = at_prompt(Instant::now());
        keepalive.screen(b"\x1b[?1049h");
        assert_eq!(keepalive.hold(true), Some(KeepaliveHold::AlternateScreen));
        assert_eq!(keepalive.due(true), None);
        keepalive.screen(b"\x1b[?1049l\r\nt@h:~$ ");
        assert_eq!(keepalive.hold(true), None);
    }

    #[test]
    fn a_line_that_asks_for_a_password_holds_it_back() {
        let mut keepalive = at_prompt(Instant::now());
        keepalive.screen(b"\r\n[sudo] password for t: ");
        assert_eq!(keepalive.hold(true), Some(KeepaliveHold::SecretPrompt));
        assert_eq!(keepalive.due(true), None);
        // The cursor line is what counts: a new line moves on.
        keepalive.screen(b"\r\nt@h:~$ ");
        assert_eq!(keepalive.hold(true), None);
        // However the prompt is drawn: colours, cursor moves, erased characters.
        keepalive.screen(b"\r\x1b[KPass\x1b[1mwordx\x08:\x1b]0;title\x07 ");
        assert_eq!(keepalive.hold(true), Some(KeepaliveHold::SecretPrompt));
    }
}
