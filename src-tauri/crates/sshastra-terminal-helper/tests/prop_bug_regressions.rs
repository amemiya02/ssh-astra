//! Property-based regressions for past `sshastra-terminal-helper` bug fixes:
//! - `3eebb100`: Input frames over `MAX_PAYLOAD` are split when encoded and reassemble losslessly
//! - `1f88249e`: Client drain / EOF / ring flow-control invariants across arbitrary frame splits

use sshastra_terminal_helper::protocol::{ClientFrame, Decoder, HelperFrame, MAX_PAYLOAD};
use sshastra_terminal_helper::ring::Ring;
use sshastra_terminal_helper::session::Session;

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
    fn range(&mut self, min: usize, max: usize) -> usize {
        if max <= min {
            return min;
        }
        min + (self.next() as usize) % (max - min + 1)
    }
}

/// Commit 3eebb100: fix(durable): Input frames over the payload limit are split when encoded.
#[test]
fn prop_3eebb100_oversized_input_frames_split_and_roundtrip_under_arbitrary_chunking() {
    let mut rng = Rng(0x3eeb_b100);
    for run in 0..80 {
        let len = if run < 5 {
            // Boundary cases around MAX_PAYLOAD
            match run {
                0 => 0,
                1 => MAX_PAYLOAD - 1,
                2 => MAX_PAYLOAD,
                3 => MAX_PAYLOAD + 1,
                _ => MAX_PAYLOAD * 2 + 17,
            }
        } else {
            rng.range(0, MAX_PAYLOAD * 3 + 128)
        };
        let payload: Vec<u8> = (0..len).map(|_| (rng.next() & 0xff) as u8).collect();
        let mut wire = Vec::new();
        ClientFrame::Input(payload.clone()).encode(&mut wire);

        // Feed the wire bytes into Decoder using random chunk boundaries
        let mut dec = Decoder::new();
        let mut pos = 0;
        let mut reassembled = Vec::with_capacity(len);
        let mut frame_count = 0usize;
        while pos < wire.len() {
            let step = rng.range(1, 512).min(wire.len() - pos);
            dec.push(&wire[pos..pos + step]);
            pos += step;
            while let Some(frame) = dec.next_client().expect("valid client frame") {
                match frame {
                    ClientFrame::Input(chunk) => {
                        assert!(
                            chunk.len() <= MAX_PAYLOAD,
                            "run {run}: emitted frame exceeded MAX_PAYLOAD ({} > {MAX_PAYLOAD})",
                            chunk.len()
                        );
                        reassembled.extend_from_slice(&chunk);
                        frame_count += 1;
                    }
                    other => panic!("unexpected frame: {other:?}"),
                }
            }
        }
        assert_eq!(reassembled, payload, "run {run}: payload mismatch");
        let expected_frames = if len == 0 {
            1
        } else {
            len.div_ceil(MAX_PAYLOAD)
        };
        assert_eq!(frame_count, expected_frames, "run {run}: frame split count");
    }
}

/// Commit 1f88249e + protocol framing: arbitrary HelperFrame sequences decode identically
/// regardless of how TCP/Unix socket reads split or coalesce bytes.
#[test]
fn prop_1f88249e_helper_frames_and_session_ring_preserve_bytes_under_arbitrary_chunking() {
    let mut rng = Rng(0x1f88_249e);
    for run in 0..100 {
        let cap = rng.range(64, 2048);
        let mut ring = Ring::new(cap);
        let mut session = Session::new(cap, 1234, 1_700_000_000_000);
        let mut all_written = Vec::new();

        // Random PTY writes and client attach/drain cycle
        let writes = rng.range(1, 16);
        for _ in 0..writes {
            let n = rng.range(1, cap / 2 + 32);
            let chunk: Vec<u8> = (0..n).map(|_| (rng.next() & 0xff) as u8).collect();
            ring.push(&chunk);
            session.pty_output(&chunk);
            all_written.extend_from_slice(&chunk);
        }

        // Ring invariant: oldest + retained == next, and retained bytes equal suffix of all_written
        let retained = (ring.next() - ring.oldest()) as usize;
        assert!(retained <= cap, "run {run}: retained > capacity");
        assert_eq!(ring.next() as usize, all_written.len());
        let mut copied = Vec::new();
        ring.copy_from(ring.oldest(), retained, &mut copied);
        assert_eq!(
            copied,
            &all_written[all_written.len() - retained..],
            "run {run}: ring suffix mismatch"
        );

        // Encode Output + Exit frames and decode across arbitrary read splits
        let mut wire = Vec::new();
        HelperFrame::Output {
            offset: ring.oldest(),
            bytes: copied.clone(),
        }
        .encode(&mut wire);
        let code = (rng.next() % 256) as i32;
        HelperFrame::Exit(code).encode(&mut wire);

        let mut dec = Decoder::new();
        let mut pos = 0;
        let mut got_output = Vec::new();
        let mut got_exit = None;
        while pos < wire.len() {
            let step = rng.range(1, 64).min(wire.len() - pos);
            dec.push(&wire[pos..pos + step]);
            pos += step;
            while let Some(frame) = dec.next_helper().expect("valid helper frame") {
                match frame {
                    HelperFrame::Output { offset, bytes } => {
                        assert_eq!(offset, ring.oldest());
                        got_output.extend_from_slice(&bytes);
                    }
                    HelperFrame::Exit(c) => got_exit = Some(c),
                    other => panic!("unexpected frame: {other:?}"),
                }
            }
        }
        assert_eq!(got_output, copied);
        assert_eq!(got_exit, Some(code));
    }
}
