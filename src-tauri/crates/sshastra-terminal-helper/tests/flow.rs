//! Flow control while a client is attached (ADR 0004, "Flow control").

use sshastra_terminal_helper::flow::Flow;

const MIB: u64 = 1024 * 1024;

#[test]
fn the_shipped_ring_sends_one_mebibyte_ahead_of_the_last_ack() {
    let flow = Flow::for_ring(4 * MIB as usize);
    assert_eq!(flow.sendable(0, 0), MIB as usize);
    assert_eq!(flow.sendable(MIB - 10, 0), 10);
    assert_eq!(flow.sendable(MIB, 0), 0);
    assert_eq!(flow.sendable(3 * MIB, 2 * MIB + 1), 1);
}

#[test]
fn reading_the_pty_stops_when_unsent_bytes_reach_ring_minus_window() {
    let flow = Flow::for_ring(4 * MIB as usize);
    assert_eq!(flow.readable(0), 3 * MIB as usize);
    assert_eq!(flow.readable(3 * MIB - 1), 1);
    assert_eq!(flow.readable(3 * MIB), 0);
    assert_eq!(flow.readable(4 * MIB), 0);
}

#[test]
fn a_small_test_ring_scales_the_window_down() {
    let flow = Flow::for_ring(4096);
    assert_eq!(flow.sendable(0, 0), 1024);
    assert_eq!(flow.readable(0), 3072);
}

/// Whatever the reader and the client do, an attached client never loses a
/// byte it has not acknowledged: `next - acked` stays within the ring.
#[test]
fn an_attached_client_never_loses_unacknowledged_output() {
    let capacity = 4096;
    let flow = Flow::for_ring(capacity);
    let (mut next, mut sent, mut acked) = (0u64, 0u64, 0u64);
    for step in 0..10_000u64 {
        next += flow.readable(next - sent).min(700) as u64;
        sent += flow.sendable(sent, acked).min((next - sent) as usize) as u64;
        if step % 3 == 0 {
            acked = sent;
        }
        assert!(next - acked <= capacity as u64, "step {step}");
    }
    assert!(acked > 100_000);
}
