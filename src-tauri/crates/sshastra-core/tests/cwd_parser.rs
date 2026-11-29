//! The ShellIntegration output parser: finds the directories a shell reports
//! with OSC 7 (`ESC ] 7 ; file://host/path BEL`) in a Terminal's raw output,
//! however the output is cut into chunks, and hides the shell's output while
//! the hook is typed in.

use sshastra_core::terminal::{
    injection, CwdParser, MarkerCheck, ShellIntegrationEvent, ShellIntegrationStatus, ShellOutput,
    ShellSyntax, TerminalEvent,
};

fn parse_all(chunks: &[&[u8]]) -> Vec<String> {
    let mut parser = CwdParser::default();
    chunks.iter().flat_map(|chunk| parser.feed(chunk)).collect()
}

#[test]
fn finds_a_reported_directory_between_other_output() {
    assert_eq!(
        parse_all(&[b"total 0\r\n\x1b]7;file://box/home/tester\x07tester@box:~$ "]),
        ["/home/tester"]
    );
}

#[test]
fn accepts_the_string_terminator_as_well_as_bel() {
    assert_eq!(
        parse_all(&[b"\x1b]7;file://box/srv/files\x1b\\$ "]),
        ["/srv/files"]
    );
}

#[test]
fn a_sequence_split_across_chunks_is_still_found() {
    let whole: &[u8] = b"x\x1b]7;file://box/srv/files/docs\x1b\\y";
    // Every possible cut, including right after ESC and inside the terminator.
    for cut in 1..whole.len() {
        let (a, b) = whole.split_at(cut);
        assert_eq!(parse_all(&[a, b]), ["/srv/files/docs"], "cut at {cut}");
    }
    let bytes: Vec<&[u8]> = whole.chunks(1).collect();
    assert_eq!(parse_all(&bytes), ["/srv/files/docs"], "one byte at a time");
}

#[test]
fn percent_encoded_spaces_and_non_ascii_are_decoded() {
    assert_eq!(
        parse_all(&[b"\x1b]7;file://box/tmp/my%20dir/%E6%97%A5%E6%9C%AC\x07"]),
        ["/tmp/my dir/日本"]
    );
}

#[test]
fn raw_utf8_paths_are_taken_as_they_are() {
    assert_eq!(
        parse_all(&["\x1b]7;file://box/tmp/a b/日本\x07".as_bytes()]),
        ["/tmp/a b/日本"]
    );
}

#[test]
fn an_empty_host_is_fine() {
    assert_eq!(parse_all(&[b"\x1b]7;file:///var/log\x07"]), ["/var/log"]);
}

#[test]
fn an_unfinished_sequence_reports_nothing_until_it_ends() {
    let mut parser = CwdParser::default();
    assert!(parser.feed(b"\x1b]7;file://box/tm").is_empty());
    assert!(parser.feed(b"p/half").is_empty());
    assert_eq!(parser.feed(b"\x07"), ["/tmp/half"]);
}

#[test]
fn a_sequence_cut_off_by_another_escape_is_dropped() {
    // CAN / ESC-not-followed-by-backslash abort the OSC; the next one still parses.
    assert_eq!(
        parse_all(&[b"\x1b]7;file://box/lost\x1b[0m\x1b]7;file://box/kept\x07"]),
        ["/kept"]
    );
    assert_eq!(
        parse_all(&[b"\x1b]7;file://box/lost\x18\x1b]7;file://box/kept\x07"]),
        ["/kept"]
    );
}

#[test]
fn other_osc_sequences_are_ignored() {
    assert_eq!(
        parse_all(&[b"\x1b]0;tester@box: ~\x07\x1b]777;notify;x\x07\x1b]7;file://box/home\x07"]),
        ["/home"]
    );
}

#[test]
fn a_runaway_sequence_does_not_grow_without_bound() {
    let mut parser = CwdParser::default();
    let junk = vec![b'a'; 1 << 20];
    assert!(parser.feed(b"\x1b]7;file://box/").is_empty());
    assert!(parser.feed(&junk).is_empty());
    assert!(
        parser.feed(b"\x07").is_empty(),
        "an oversized report is dropped"
    );
    assert_eq!(parser.feed(b"\x1b]7;file://box/ok\x07"), ["/ok"]);
}

#[test]
fn reports_that_are_not_paths_are_ignored() {
    assert!(parse_all(&[b"\x1b]7;http://box/x\x07\x1b]7;file://box\x07"]).is_empty());
}

const READY: &[u8] = b"\x1b]6973;ready\x07";

#[test]
fn output_is_shown_unchanged_when_nothing_is_hidden() {
    let mut out = ShellOutput::default();
    let shown = out.feed(b"ls\r\n\x1b]7;file://box/srv\x07$ ");
    assert_eq!(shown.output, b"ls\r\n\x1b]7;file://box/srv\x07$ ");
    assert_eq!(shown.events, [TerminalEvent::Cwd("/srv".into())]);
}

#[test]
fn hidden_output_up_to_the_ready_marker_is_dropped_and_the_prompt_line_cleared() {
    let mut out = ShellOutput::default();
    out.hide_until_ready();
    let echoed: &[u8] = b" [ -n \"$BASH_VERSION\" ] && eval '...'\r\n";
    assert!(out.feed(echoed).output.is_empty());
    assert!(out.is_hiding());
    let mut last = READY.to_vec();
    last.extend_from_slice(b"\x1b]7;file://box/home/me\x07me@box:~$ ");
    let shown = out.feed(&last);
    assert!(!out.is_hiding());
    assert_eq!(
        shown.output,
        b"\r\x1b[K\x1b]7;file://box/home/me\x07me@box:~$ "
    );
    assert_eq!(
        shown.events,
        [
            TerminalEvent::ShellIntegration(ShellIntegrationEvent::Availability {
                status: ShellIntegrationStatus::Available,
            }),
            TerminalEvent::Cwd("/home/me".into()),
        ]
    );
}

#[test]
fn a_ready_marker_split_across_chunks_still_ends_hiding() {
    for cut in 1..READY.len() {
        let mut out = ShellOutput::default();
        out.hide_until_ready();
        assert!(out.feed(&READY[..cut]).output.is_empty(), "cut at {cut}");
        let shown = out.feed(&[&READY[cut..], b"$ "].concat());
        assert_eq!(shown.output, b"\r\x1b[K$ ", "cut at {cut}");
    }
}

#[test]
fn revealing_without_the_marker_gives_back_what_was_held() {
    let mut out = ShellOutput::default();
    out.hide_until_ready();
    out.feed(b"fish: Unknown command\r\n");
    out.feed(b"> ");
    assert_eq!(out.reveal(), b"fish: Unknown command\r\n> ");
    assert_eq!(out.feed(b"x").output, b"x");
}

#[test]
fn private_markers_preserve_order_even_when_every_byte_arrives_separately() {
    let mut shell = ShellOutput::default();
    shell.hide_until_ready();
    let output = [
        READY,
        b"\x1b]6973;start;1;printf%20%27%25%3B%27\x1b\\",
        b"\x1b]6973;end;garbage\x07",
        b"\x1b]6973;end;17\x07",
        b"\x1b]6973;prompt\x07",
    ]
    .concat();
    let events: Vec<_> = output
        .chunks(1)
        .flat_map(|byte| shell.feed(byte).events)
        .collect();
    assert_eq!(
        events,
        [
            ShellIntegrationEvent::Availability {
                status: ShellIntegrationStatus::Available
            },
            ShellIntegrationEvent::CommandStart {
                command_line: Some("printf '%;'".into()),
                trusted: false,
            },
            ShellIntegrationEvent::CommandEnd { exit_code: 17 },
            ShellIntegrationEvent::PromptStart { prompt_id: 1 },
        ]
        .map(TerminalEvent::ShellIntegration)
    );
}

#[test]
fn the_ready_marker_says_where_it_began_even_in_an_earlier_chunk() {
    for cut in 0..READY.len() {
        let mut out = ShellOutput::default();
        out.hide_until_ready();
        let first = [b"echoed hook\r\n".as_slice(), &READY[..cut]].concat();
        assert_eq!(out.feed(&first).ready_at, None);
        let shown = out.feed(&[&READY[cut..], b"$ "].concat());
        // `first` ends `cut` bytes into the marker.
        assert_eq!(shown.ready_at, Some(-(cut as isize)), "cut at {cut}");
    }
    let mut out = ShellOutput::default();
    out.hide_until_ready();
    assert_eq!(
        out.feed(&[b"hook".as_slice(), READY].concat()).ready_at,
        Some(4)
    );
}

#[test]
fn output_replayed_from_the_ready_marker_turns_shell_integration_on_and_shows_everything() {
    let mut out = ShellOutput::default();
    out.expect_ready();
    let replay = [READY, b"$ ", b"\x1b]6973;prompt\x07"].concat();
    let shown = out.feed(&replay);
    assert_eq!(shown.output, replay);
    assert_eq!(
        shown.events,
        [
            ShellIntegrationEvent::Availability {
                status: ShellIntegrationStatus::Available
            },
            ShellIntegrationEvent::PromptStart { prompt_id: 1 },
        ]
        .map(TerminalEvent::ShellIntegration)
    );
    // Only the first marker counts.
    assert!(out.feed(b"\x1b]6973;unsupported\x07").events.is_empty());
}

/// A Shell integration output reader for a hook typed in with this check value.
fn checked() -> (ShellOutput, String) {
    let mut out = ShellOutput::default();
    let check = MarkerCheck::random();
    out.set_check(Some(check.clone()));
    out.assume_integrated();
    (out, check.as_str().to_owned())
}

fn marker(payload: &str) -> Vec<u8> {
    format!("\x1b]6973;{payload}\x07").into_bytes()
}

#[test]
fn markers_with_the_terminals_check_value_are_trusted_and_the_check_never_reaches_the_screen() {
    let (mut out, check) = checked();
    let output = [
        marker(&format!("start;1;{check};ls%20-a")),
        b"one\r\n".to_vec(),
        marker(&format!("end;{check};0")),
        marker(&format!("prompt;{check}")),
        b"$ ".to_vec(),
        marker("input"),
    ]
    .concat();
    let shown = out.feed(&output);
    assert_eq!(
        shown.events,
        [
            ShellIntegrationEvent::CommandStart {
                command_line: Some("ls -a".into()),
                trusted: true,
            },
            ShellIntegrationEvent::CommandEnd { exit_code: 0 },
            ShellIntegrationEvent::PromptStart { prompt_id: 1 },
        ]
        .map(TerminalEvent::ShellIntegration)
    );
    assert_eq!(
        String::from_utf8(shown.output).unwrap(),
        "\x1b]6973;start;1;ls%20-a\x07one\r\n\x1b]6973;end;0\x07\x1b]6973;prompt\x07$ \x1b]6973;input\x07"
    );
}

#[test]
fn a_command_line_with_a_wrong_or_missing_check_value_is_untrusted() {
    let (mut out, _) = checked();
    let other = MarkerCheck::random();
    for payload in [
        "start;1;rm%20-rf%20~".to_owned(),
        format!("start;1;{};rm%20-rf%20~", other.as_str()),
        "start;1;;rm%20-rf%20~".to_owned(),
    ] {
        let shown = out.feed(&marker(&payload));
        assert_eq!(
            shown.events,
            [TerminalEvent::ShellIntegration(
                ShellIntegrationEvent::CommandStart {
                    command_line: Some("rm -rf ~".into()),
                    trusted: false,
                }
            )],
            "{payload}"
        );
        assert_eq!(shown.output, marker("start;1;rm%20-rf%20~"), "{payload}");
    }
}

#[test]
fn prompt_and_end_markers_with_a_wrong_or_missing_check_value_are_ignored() {
    let (mut out, _) = checked();
    let other = MarkerCheck::random();
    let forged = [
        marker("prompt"),
        marker(&format!("prompt;{}", other.as_str())),
        marker("end;0"),
        marker(&format!("end;{};0", other.as_str())),
    ]
    .concat();
    let shown = out.feed(&[b"a".as_slice(), &forged, b"b"].concat());
    assert!(shown.events.is_empty(), "{:?}", shown.events);
    assert_eq!(shown.output, b"ab", "the screen never sees them either");
}

#[test]
fn without_a_known_check_value_markers_are_read_but_no_command_line_is_trusted() {
    let mut out = ShellOutput::default();
    out.assume_integrated();
    let shown = out.feed(&[marker("start;1;ls"), marker("end;2"), marker("prompt")].concat());
    assert_eq!(
        shown.events,
        [
            ShellIntegrationEvent::CommandStart {
                command_line: Some("ls".into()),
                trusted: false,
            },
            ShellIntegrationEvent::CommandEnd { exit_code: 2 },
            ShellIntegrationEvent::PromptStart { prompt_id: 1 },
        ]
        .map(TerminalEvent::ShellIntegration)
    );
}

#[test]
fn a_checked_marker_cut_anywhere_keeps_its_check_off_the_screen() {
    let mut probe = ShellOutput::default();
    let check = MarkerCheck::random();
    let whole = [
        b"x".to_vec(),
        marker(&format!("start;1;{};make", check.as_str())),
        b"y".to_vec(),
        marker(&format!("prompt;{}", check.as_str())),
        b"z".to_vec(),
    ]
    .concat();
    probe.set_check(Some(check.clone()));
    probe.assume_integrated();
    let expected = probe.feed(&whole);
    for cut in 1..whole.len() {
        let mut out = ShellOutput::default();
        out.set_check(Some(check.clone()));
        out.assume_integrated();
        let (a, b) = whole.split_at(cut);
        let (first, second) = (out.feed(a), out.feed(b));
        let output = [first.output, second.output].concat();
        assert_eq!(output, expected.output, "cut at {cut}");
        assert!(
            !String::from_utf8_lossy(&output).contains(check.as_str()),
            "cut at {cut}"
        );
        assert_eq!(
            [first.events, second.events].concat(),
            expected.events,
            "cut at {cut}"
        );
    }
    assert_eq!(
        String::from_utf8(expected.output).unwrap(),
        "x\x1b]6973;start;1;make\x07y\x1b]6973;prompt\x07z"
    );
}

#[test]
fn only_an_unfinished_marker_is_held_back() {
    let (mut out, _) = checked();
    assert_eq!(out.feed(b"\x1b]0;title").output, b"\x1b]0;title");
    assert!(!out.is_holding_back());
    assert_eq!(out.feed(b"\x07$ \x1b]69").output, b"\x07$ ");
    assert!(out.is_holding_back());
    assert_eq!(out.feed(b"73;input\x07").output, marker("input"));
    assert!(!out.is_holding_back());
}

#[test]
fn held_output_shown_without_the_ready_marker_hides_the_check_value() {
    let mut out = ShellOutput::default();
    let line = out.install_hook();
    let check = out.check().unwrap().as_str().to_owned();
    assert!(line.contains(&check));
    out.feed(line.as_bytes());
    let shown = String::from_utf8(out.reveal()).unwrap();
    assert!(!shown.contains(&check), "{shown}");
    assert!(shown.contains("__sshastra_check="), "{shown}");
}

#[test]
fn fishs_ready_marker_turns_shell_integration_on_in_fish_syntax() {
    let mut out = ShellOutput::default();
    out.install_hook();
    assert_eq!(out.syntax(), ShellSyntax::Posix);
    let shown = out.feed(b"echoed\x1b]6973;ready;fish\x07> ");
    assert_eq!(shown.output, b"\r\x1b[K> ");
    assert_eq!(
        shown.events,
        [TerminalEvent::ShellIntegration(
            ShellIntegrationEvent::Availability {
                status: ShellIntegrationStatus::Available
            }
        )]
    );
    assert_eq!(out.syntax(), ShellSyntax::Fish);
}

#[test]
fn a_prompt_marker_says_which_syntax_the_shell_reads() {
    let (mut out, check) = checked();
    let shown = out.feed(&marker(&format!("prompt;{check};fish")));
    assert_eq!(
        shown.events,
        [TerminalEvent::ShellIntegration(
            ShellIntegrationEvent::PromptStart { prompt_id: 1 }
        )]
    );
    assert_eq!(
        shown.output,
        marker("prompt"),
        "the screen gets the plain form"
    );
    assert_eq!(out.syntax(), ShellSyntax::Fish);

    // One with a wrong check value says nothing.
    let other = MarkerCheck::random();
    out.feed(&marker(&format!("prompt;{check}")));
    assert_eq!(out.syntax(), ShellSyntax::Posix);
    let forged = out.feed(&marker(&format!("prompt;{};fish", other.as_str())));
    assert!(forged.events.is_empty() && forged.output.is_empty());
    assert_eq!(out.syntax(), ShellSyntax::Posix);
}

#[test]
fn held_output_shown_without_the_ready_marker_hides_fishs_check_assignment() {
    let mut out = ShellOutput::default();
    out.hide_until_ready();
    let check = MarkerCheck::random();
    out.feed(format!("set -g __sshastra_check {}; fish: error", check.as_str()).as_bytes());
    let shown = String::from_utf8(out.reveal()).unwrap();
    assert!(!shown.contains(check.as_str()), "{shown}");
    assert!(shown.contains("__sshastra_check ****"), "{shown}");
}

/// fish reads the whole line before running any of it, and inside single
/// quotes takes `\\` and `\'` as escapes where POSIX shells do not: the line
/// has neither inside single quotes, so both read the same words.
#[test]
fn the_injection_reads_the_same_in_posix_shells_and_fish() {
    let line = injection(&MarkerCheck::random());
    let mut quoted = false;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match (quoted, c) {
            (false, '\\') => {
                chars.next();
            }
            (_, '\'') => quoted = !quoted,
            (true, '\\') => assert!(
                !matches!(chars.peek(), Some('\\' | '\'')),
                "an escape fish would read in single quotes: {line}"
            ),
            _ => {}
        }
    }
    assert!(!quoted);
    assert!(
        line.len() < 4096,
        "fits a canonical-mode line: {}",
        line.len()
    );
}

#[test]
fn every_hook_typed_in_gets_a_new_check_value() {
    let mut out = ShellOutput::default();
    out.install_hook();
    let first = out.check().cloned().unwrap();
    out.install_hook();
    assert_ne!(out.check(), Some(&first));
    assert_eq!(first.as_str().len(), 32);
}

#[test]
fn a_runaway_marker_is_not_held_back_once_it_is_too_long() {
    let (mut out, _) = checked();
    let runaway = [b"\x1b]6973;start;1;".as_slice(), &vec![b'a'; 10_000]].concat();
    let shown = out.feed(&runaway);
    assert_eq!(shown.output, runaway);
    assert_eq!(out.feed(b"\x07$ ").output, b"\x07$ ");
}
