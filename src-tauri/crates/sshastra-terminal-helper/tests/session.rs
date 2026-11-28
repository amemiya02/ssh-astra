//! What the helper answers each client, independent of sockets and PTYs.

use sshastra_terminal_helper::protocol::{
    ClientFrame, FrameError, Hello, HelperFrame, Mode, Size, Welcome, VERSION,
};
use sshastra_terminal_helper::session::{ConnId, Effect, Session};

const PID: u32 = 4242;
const STARTED_AT: u64 = 1_700_000_000_000;
const SIZE: Size = Size {
    cols: 100,
    rows: 30,
};

fn session(ring: usize) -> Session {
    Session::new(ring, PID, STARTED_AT)
}

fn hello(mode: Mode, from: u64) -> ClientFrame {
    ClientFrame::Hello(Hello {
        version: VERSION,
        mode,
        from,
        size: SIZE,
    })
}

fn send(session: &mut Session, conn: ConnId, frame: ClientFrame) -> Vec<Effect> {
    let mut out = Vec::new();
    session.received(conn, frame, &mut out);
    out
}

/// Every frame the attached client may be sent right now.
fn drain(session: &mut Session, conn: ConnId) -> Vec<HelperFrame> {
    std::iter::from_fn(|| session.next_frame(conn)).collect()
}

fn output(offset: u64, bytes: &[u8]) -> HelperFrame {
    HelperFrame::Output {
        offset,
        bytes: bytes.to_vec(),
    }
}

fn welcome(start: u64, oldest: u64, next: u64, attached_elsewhere: bool) -> Effect {
    Effect::Send(
        1,
        HelperFrame::Welcome(Welcome {
            version: VERSION,
            start,
            oldest,
            next,
            pid: PID,
            started_at: STARTED_AT,
            attached_elsewhere,
        }),
    )
}

#[test]
fn an_attach_replays_from_its_offset_then_streams_live_output() {
    let mut s = session(1024);
    s.pty_output(b"hello ");
    s.pty_output(b"world");

    let effects = send(&mut s, 1, hello(Mode::Attach, 6));
    assert_eq!(effects, [welcome(6, 0, 11, false), Effect::Resize(SIZE)]);
    assert_eq!(s.attached(), Some(1));
    assert_eq!(drain(&mut s, 1), [output(6, b"world")]);

    s.pty_output(b"!");
    assert_eq!(drain(&mut s, 1), [output(11, b"!")]);
}

#[test]
fn an_attach_from_overwritten_output_starts_at_the_oldest_byte() {
    // A 16-byte ring has a 4-byte window.
    let mut s = session(16);
    s.pty_output(b"abcdefghijklmnopqrst");
    let effects = send(&mut s, 1, hello(Mode::Attach, 1));
    assert_eq!(effects[0], welcome(4, 4, 20, false));
    assert_eq!(s.next_frame(1), Some(output(4, b"efgh")));
}

#[test]
fn an_attach_from_beyond_the_output_starts_at_the_next_byte() {
    let mut s = session(16);
    s.pty_output(b"abc");
    let effects = send(&mut s, 1, hello(Mode::Attach, 99));
    assert_eq!(effects[0], welcome(3, 0, 3, false));
    assert_eq!(drain(&mut s, 1), []);
}

#[test]
fn a_new_client_takes_over_and_the_previous_one_is_told_and_closed() {
    let mut s = session(16);
    s.pty_output(b"abc");
    send(&mut s, 1, hello(Mode::Attach, 0));
    drain(&mut s, 1);

    let effects = send(&mut s, 2, hello(Mode::Attach, 3));
    assert_eq!(effects[0], Effect::Send(1, HelperFrame::TakenOver));
    assert_eq!(effects[1], Effect::Close(1));
    let Effect::Send(2, HelperFrame::Welcome(w)) = &effects[2] else {
        panic!("no welcome: {effects:?}");
    };
    assert!(w.attached_elsewhere);
    assert_eq!(s.attached(), Some(2));
    assert_eq!(s.next_frame(1), None);
}

#[test]
fn a_peek_answers_and_closes_without_touching_the_attached_client() {
    let mut s = session(16);
    s.pty_output(b"abc");
    send(&mut s, 1, hello(Mode::Attach, 0));

    let effects = send(&mut s, 2, hello(Mode::Peek, 0));
    let Effect::Send(2, HelperFrame::Welcome(w)) = &effects[0] else {
        panic!("no welcome: {effects:?}");
    };
    assert_eq!((w.start, w.next, w.attached_elsewhere), (0, 3, true));
    assert_eq!(effects[1..], [Effect::Close(2)]);
    assert_eq!(s.attached(), Some(1));
}

#[test]
fn output_runs_ahead_of_acknowledgements_only_by_the_window() {
    // A 4096-byte ring has a 1024-byte window.
    let mut s = session(4096);
    s.pty_output(&[b'x'; 2000]);
    send(&mut s, 1, hello(Mode::Attach, 0));

    let frames = drain(&mut s, 1);
    let sent: usize = frames
        .iter()
        .map(|f| match f {
            HelperFrame::Output { bytes, .. } => bytes.len(),
            other => panic!("{other:?}"),
        })
        .sum();
    assert_eq!(sent, 1024);

    send(&mut s, 1, ClientFrame::Ack(1000));
    assert_eq!(drain(&mut s, 1), [output(1024, &[b'x'; 976])]);
}

#[test]
fn the_pty_is_read_without_limit_only_while_no_client_is_attached() {
    let mut s = session(4096);
    assert_eq!(s.pty_read_limit(), usize::MAX);

    send(&mut s, 1, hello(Mode::Attach, 0));
    assert_eq!(s.pty_read_limit(), 3072);
    s.pty_output(&[b'x'; 3000]);
    assert_eq!(s.pty_read_limit(), 72);

    s.disconnected(1);
    assert_eq!(s.attached(), None);
    assert_eq!(s.pty_read_limit(), usize::MAX);
}

#[test]
fn input_resize_and_terminate_from_the_attached_client_become_effects() {
    let mut s = session(16);
    send(&mut s, 1, hello(Mode::Attach, 0));
    let size = Size {
        cols: 132,
        rows: 50,
    };
    assert_eq!(
        send(&mut s, 1, ClientFrame::Input(b"ls\r".to_vec())),
        [Effect::Input(b"ls\r".to_vec())]
    );
    assert_eq!(
        send(&mut s, 1, ClientFrame::Resize(size)),
        [Effect::Resize(size)]
    );
    assert_eq!(send(&mut s, 1, ClientFrame::Terminate), [Effect::Terminate]);
}

#[test]
fn a_client_must_say_hello_first() {
    let mut s = session(16);
    let effects = send(&mut s, 1, ClientFrame::Input(b"x".to_vec()));
    assert!(matches!(
        &effects[0],
        Effect::Send(1, HelperFrame::Error(_))
    ));
    assert_eq!(effects[1..], [Effect::Close(1)]);
    assert_eq!(s.attached(), None);
}

#[test]
fn a_protocol_error_closes_the_connection_with_the_reason() {
    let mut s = session(16);
    send(&mut s, 1, hello(Mode::Attach, 0));
    let mut out = Vec::new();
    s.refused(1, FrameError::UnsupportedVersion(9), &mut out);
    let Effect::Send(1, HelperFrame::Error(reason)) = &out[0] else {
        panic!("{out:?}");
    };
    assert!(reason.contains("version 9"), "{reason}");
    assert_eq!(out[1..], [Effect::Close(1)]);
    assert_eq!(s.attached(), None);
}

#[test]
fn the_attached_client_gets_the_last_output_then_the_exit_code() {
    let mut s = session(16);
    send(&mut s, 1, hello(Mode::Attach, 0));
    s.pty_output(b"bye");
    s.exited(7);
    assert!(!s.finished());
    assert_eq!(drain(&mut s, 1), [output(0, b"bye"), HelperFrame::Exit(7)]);
    assert!(s.finished());
}

#[test]
fn a_client_attaching_after_the_shell_ended_learns_the_exit_code() {
    let mut s = session(16);
    s.pty_output(b"bye");
    s.exited(130);
    assert!(s.finished());
    send(&mut s, 1, hello(Mode::Attach, 3));
    assert!(!s.finished());
    assert_eq!(drain(&mut s, 1), [HelperFrame::Exit(130)]);
    assert!(s.finished());
}
