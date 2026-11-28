//! Output numbering and overwriting in the ring buffer.

use sshastra_terminal_helper::ring::Ring;

fn read_all(ring: &Ring, from: u64) -> Vec<u8> {
    let mut out = Vec::new();
    ring.copy_from(from, usize::MAX, &mut out);
    out
}

#[test]
fn every_byte_gets_the_next_offset_from_zero() {
    let mut ring = Ring::new(16);
    assert_eq!((ring.oldest(), ring.next()), (0, 0));
    ring.push(b"abc");
    ring.push(b"de");
    assert_eq!((ring.oldest(), ring.next()), (0, 5));
    assert_eq!(read_all(&ring, 0), b"abcde");
    assert_eq!(read_all(&ring, 3), b"de");
    assert_eq!(read_all(&ring, 5), b"");
}

#[test]
fn a_full_ring_drops_the_oldest_bytes_and_moves_oldest_forward() {
    let mut ring = Ring::new(4);
    ring.push(b"abc");
    ring.push(b"def");
    assert_eq!((ring.oldest(), ring.next()), (2, 6));
    assert_eq!(read_all(&ring, 2), b"cdef");

    // A single push longer than the ring keeps only its tail.
    ring.push(b"0123456789");
    assert_eq!((ring.oldest(), ring.next()), (12, 16));
    assert_eq!(read_all(&ring, 12), b"6789");
}

#[test]
fn copying_stops_at_the_limit() {
    let mut ring = Ring::new(8);
    ring.push(b"abcdefgh");
    let mut out = Vec::new();
    assert_eq!(ring.copy_from(1, 3, &mut out), 3);
    assert_eq!(out, b"bcd");
}
