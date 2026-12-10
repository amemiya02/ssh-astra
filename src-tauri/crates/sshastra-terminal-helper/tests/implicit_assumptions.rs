//! Executable counterexamples for uncovered implicit assumptions in `sshastra-terminal-helper`.

use sshastra_terminal_helper::protocol::{ClientFrame, Hello, HelperFrame, Mode, Size, VERSION};
use sshastra_terminal_helper::session::{ConnId, Session};

/// Assumption 2.1: When PTY output overwrites past `client.sent` (so `ring.oldest() > client.sent`),
/// `Session::next_frame` must align `client.sent` to `ring.oldest()` before labeling
/// `HelperFrame::Output { offset, .. }` so bytes are NEVER emitted with a stale offset and
/// NEVER delivered twice.
#[test]
fn a2_1_session_next_frame_aligns_offset_when_ring_overruns_client_sent() {
    let mut session = Session::new(64, 1234, 1_700_000_000_000);
    let conn: ConnId = 1;
    let mut effects = Vec::new();
    session.received(
        conn,
        ClientFrame::Hello(Hello {
            version: VERSION,
            mode: Mode::Attach,
            from: 0,
            size: Size { cols: 80, rows: 24 },
        }),
        &mut effects,
    );

    // Push 100 bytes into a 64-byte ring without draining client -> ring.oldest = 36, client.sent = 0
    let data: Vec<u8> = (0u8..100).collect();
    session.pty_output(&data);

    // Drain all remaining frames (acknowledging each flow-control window) and verify every
    // frame carries the exact stream offset starting at 36 with zero duplicates or stale offsets.
    let mut expected_offset = 36u64;
    let mut collected = Vec::new();
    while let Some(frame) = session.next_frame(conn) {
        match frame {
            HelperFrame::Output { offset, bytes } => {
                assert_eq!(offset, expected_offset, "stale or duplicate offset emitted");
                expected_offset += bytes.len() as u64;
                collected.extend_from_slice(&bytes);
                effects.clear();
                session.received(conn, ClientFrame::Ack(expected_offset), &mut effects);
            }
            other => panic!("expected Output, got {other:?}"),
        }
    }
    assert_eq!(collected, &data[36..]);
    assert_eq!(expected_offset, 100);
    assert!(session.next_frame(conn).is_none());
}
