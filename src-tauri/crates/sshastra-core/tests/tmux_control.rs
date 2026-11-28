//! The tmux control mode protocol (`tmux -CC`) as the core reads it: the
//! notifications about windows, panes and sessions, the replies to commands,
//! the escaped output of panes, and where control mode ends. The streams
//! below are what tmux 3.3 printed in the Docker test image.

use sshastra_core::terminal::tmux::{
    ControlEvent, ControlParser, Notification, PaneId, SessionId, WindowId,
};

/// Feeds `stream` to a new parser in one piece.
fn parse(stream: &[u8]) -> (Vec<ControlEvent>, Option<usize>) {
    let mut parser = ControlParser::new();
    let fed = parser.feed(stream);
    (fed.events, fed.ended)
}

/// Feeds `stream` a byte at a time: the result must not depend on where
/// chunks split.
fn parse_bytewise(stream: &[u8]) -> (Vec<ControlEvent>, Option<usize>) {
    let mut parser = ControlParser::new();
    let mut events = Vec::new();
    for (at, byte) in stream.iter().enumerate() {
        let fed = parser.feed(std::slice::from_ref(byte));
        events.extend(fed.events);
        if let Some(ended) = fed.ended {
            return (events, Some(at + ended));
        }
    }
    (events, None)
}

fn notifications(events: &[ControlEvent]) -> Vec<Notification> {
    events
        .iter()
        .filter_map(|event| match event {
            ControlEvent::Notification(n) => Some(n.clone()),
            _ => None,
        })
        .collect()
}

const ATTACH: &[u8] = b"%begin 1795897043 260 0\r\n\
%end 1795897043 260 0\r\n\
%window-add @0\r\n\
%sessions-changed\r\n\
%session-changed $0 x\r\n\
%output %0 \\033[?2004hroot@ffce6dbe7e16:/# \r\n\
%begin 1795897044 266 1\r\n\
%end 1795897044 266 1\r\n\
%window-pane-changed @0 %1\r\n\
%layout-change @0 8205,80x24,0,0{40x24,0,0,0,39x24,41,0,1} 8205,80x24,0,0{40x24,0,0,0,39x24,41,0,1} *\r\n\
%window-renamed @0 my logs\r\n\
%session-window-changed $0 @1\r\n\
%window-close @1\r\n";

#[test]
fn window_pane_and_session_notifications_are_read() {
    let (events, ended) = parse(ATTACH);

    assert_eq!(ended, None);
    assert_eq!(
        notifications(&events),
        [
            Notification::WindowAdd {
                window: WindowId(0)
            },
            Notification::SessionsChanged,
            Notification::SessionChanged {
                session: SessionId(0),
                name: "x".into()
            },
            Notification::WindowPaneChanged {
                window: WindowId(0),
                pane: PaneId(1)
            },
            Notification::LayoutChange {
                window: WindowId(0),
                layout: "8205,80x24,0,0{40x24,0,0,0,39x24,41,0,1}".into(),
                visible_layout: Some("8205,80x24,0,0{40x24,0,0,0,39x24,41,0,1}".into()),
                flags: "*".into(),
            },
            Notification::WindowRenamed {
                window: WindowId(0),
                name: "my logs".into()
            },
            Notification::SessionWindowChanged {
                session: SessionId(0),
                window: WindowId(1)
            },
            Notification::WindowClose {
                window: WindowId(1)
            },
        ]
    );
    assert_eq!(parse_bytewise(ATTACH), (events, None));
}

#[test]
fn notifications_from_older_and_newer_tmux_versions_are_read() {
    let stream = b"%layout-change @2 b25f,80x24,0,0,2\n\
%session-renamed $3 work\n\
%session-renamed legacy\n\
%unlinked-window-add @7\n\
%unlinked-window-renamed @7 other\n\
%unlinked-window-close @7\n\
%client-session-changed /dev/pts/3 $1 second\n\
%client-detached /dev/pts/3\n\
%pane-mode-changed %4\n\
%pause %4\n\
%continue %4\n\
%paste-buffer-changed buffer0\n\
%paste-buffer-deleted buffer0\n\
%message hello there\n\
%config-error /etc/tmux.conf:1: unknown command: x\n\
%some-future-notification 1 2 3\n";
    let (events, _) = parse(stream);

    assert_eq!(
        notifications(&events),
        [
            Notification::LayoutChange {
                window: WindowId(2),
                layout: "b25f,80x24,0,0,2".into(),
                visible_layout: None,
                flags: String::new(),
            },
            Notification::SessionRenamed {
                session: Some(SessionId(3)),
                name: "work".into()
            },
            Notification::SessionRenamed {
                session: None,
                name: "legacy".into()
            },
            Notification::UnlinkedWindowAdd {
                window: WindowId(7)
            },
            Notification::UnlinkedWindowRenamed {
                window: WindowId(7),
                name: "other".into()
            },
            Notification::UnlinkedWindowClose {
                window: WindowId(7)
            },
            Notification::ClientSessionChanged {
                client: "/dev/pts/3".into(),
                session: SessionId(1),
                name: "second".into()
            },
            Notification::ClientDetached {
                client: "/dev/pts/3".into()
            },
            Notification::PaneModeChanged { pane: PaneId(4) },
            Notification::Pause { pane: PaneId(4) },
            Notification::Continue { pane: PaneId(4) },
            Notification::PasteBufferChanged {
                name: "buffer0".into()
            },
            Notification::PasteBufferDeleted {
                name: "buffer0".into()
            },
            Notification::Message {
                text: "hello there".into()
            },
            Notification::ConfigError {
                text: "/etc/tmux.conf:1: unknown command: x".into()
            },
            Notification::Unknown {
                line: "%some-future-notification 1 2 3".into()
            },
        ]
    );
}

#[test]
fn command_replies_carry_their_lines_and_whether_they_failed() {
    let stream = b"%begin 1795897031 269 1\r\n\
parse error: syntax error\r\n\
%error 1795897031 269 1\r\n\
%begin 1795897032 271 1\r\n\
@0 bash\r\n\
%1 a line that looks like a notification\r\n\
%end 1795897032 271 1\r\n\
%begin 1795897032 272 1\r\n\
%end 1795897032 272 1\r\n";
    let expected = vec![
        ControlEvent::Reply {
            number: 269,
            ok: false,
            from_this_client: true,
            lines: vec!["parse error: syntax error".into()],
        },
        ControlEvent::Reply {
            number: 271,
            ok: true,
            from_this_client: true,
            lines: vec![
                "@0 bash".into(),
                "%1 a line that looks like a notification".into(),
            ],
        },
        ControlEvent::Reply {
            number: 272,
            ok: true,
            from_this_client: true,
            lines: vec![],
        },
    ];

    assert_eq!(parse(stream), (expected.clone(), None));
    assert_eq!(parse_bytewise(stream), (expected, None));
}

#[test]
fn a_reply_tmux_sent_on_its_own_is_marked_so() {
    let (events, _) = parse(b"%begin 1795897043 260 0\n%end 1795897043 260 0\n");

    assert_eq!(
        events,
        [ControlEvent::Reply {
            number: 260,
            ok: true,
            from_this_client: false,
            lines: vec![],
        }]
    );
}

#[test]
fn pane_output_is_unescaped() {
    let stream = "%output %0 printf \"a\\134tb\"\\015\\012\\033[?2004l\\015\r\n\
%output %0 a\\011b\r\n\
%output %12 caf\u{e9} \u{1f600}\\134x\\\r\n\
%extended-output %3 25 : late\\012\r\n"
        .as_bytes();
    let expected = vec![
        ControlEvent::Output {
            pane: PaneId(0),
            data: b"printf \"a\\tb\"\r\n\x1b[?2004l\r".to_vec(),
        },
        ControlEvent::Output {
            pane: PaneId(0),
            data: b"a\tb".to_vec(),
        },
        ControlEvent::Output {
            pane: PaneId(12),
            // A backslash not followed by three octal digits is itself.
            data: "caf\u{e9} \u{1f600}\\x\\".as_bytes().to_vec(),
        },
        ControlEvent::Output {
            pane: PaneId(3),
            data: b"late\n".to_vec(),
        },
    ];

    assert_eq!(parse(stream), (expected.clone(), None));
    assert_eq!(parse_bytewise(stream), (expected, None));
}

#[test]
fn control_mode_ends_after_exit_and_the_string_terminator() {
    let stream = b"%output %0 bye\r\n%exit\r\n\x1b\\tester@ssh:~$ ";
    let rest = stream.len() - b"tester@ssh:~$ ".len();
    let expected = vec![
        ControlEvent::Output {
            pane: PaneId(0),
            data: b"bye".to_vec(),
        },
        ControlEvent::Exit { reason: None },
    ];

    assert_eq!(parse(stream), (expected.clone(), Some(rest)));
    assert_eq!(parse_bytewise(stream), (expected, Some(rest)));
}

#[test]
fn exit_carries_its_reason() {
    let (events, ended) = parse(b"%exit server exited\n\x1b\\");

    assert_eq!(
        events,
        [ControlEvent::Exit {
            reason: Some("server exited".into())
        }]
    );
    assert_eq!(ended, Some(b"%exit server exited\n\x1b\\".len()));
}

#[test]
fn output_that_is_not_the_protocol_ends_control_mode() {
    // The tmux client was killed: no `%exit`, the shell's prompt follows.
    let stream = b"%output %0 x\n%window-add @3\ntester@ssh:~$ ";
    let rest = stream.len() - b"tester@ssh:~$ ".len();
    let (events, ended) = parse(stream);

    assert_eq!(ended, Some(rest));
    assert_eq!(events.len(), 2);
    assert_eq!(parse_bytewise(stream).1, Some(rest));
}

#[test]
fn nothing_is_read_after_control_mode_ended() {
    let mut parser = ControlParser::new();
    assert!(parser.feed(b"%exit\n\x1b\\").ended.is_some());

    let fed = parser.feed(b"%window-add @1\n");

    assert_eq!(fed.events, []);
    assert_eq!(fed.ended, Some(0));
}
