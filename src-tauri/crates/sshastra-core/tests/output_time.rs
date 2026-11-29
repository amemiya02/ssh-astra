//! Arrival times of a Terminal's output, for the time column: the first chunk
//! is stamped, and after that a chunk only once the last stamp is
//! `OutputClock::INTERVAL_MS` old, so continuous output costs a few stamps a
//! second however it is cut into chunks.

use sshastra_core::terminal::OutputClock;

#[test]
fn stamps_the_first_output_with_its_arrival_time() {
    let mut clock = OutputClock::default();
    assert_eq!(clock.stamp(1_700_000_000_000), Some(1_700_000_000_000));
}

#[test]
fn leaves_output_close_after_a_stamp_to_that_stamp() {
    let mut clock = OutputClock::default();
    clock.stamp(10_000);
    assert_eq!(clock.stamp(10_001), None);
    assert_eq!(clock.stamp(10_000 + OutputClock::INTERVAL_MS - 1), None);
}

#[test]
fn stamps_output_again_once_the_last_stamp_is_old_enough() {
    let mut clock = OutputClock::default();
    clock.stamp(10_000);
    clock.stamp(10_050);
    assert_eq!(
        clock.stamp(10_000 + OutputClock::INTERVAL_MS),
        Some(10_000 + OutputClock::INTERVAL_MS)
    );
    assert_eq!(clock.stamp(10_150), None);
    assert_eq!(clock.stamp(15_000), Some(15_000));
}

#[test]
fn stamps_output_at_once_when_the_system_clock_went_back() {
    let mut clock = OutputClock::default();
    clock.stamp(10_000);
    assert_eq!(clock.stamp(9_000), Some(9_000));
    assert_eq!(clock.stamp(9_010), None);
}
