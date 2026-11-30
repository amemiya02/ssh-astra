//! The frame codec, byte for byte as ADR 0004 lays it out.

use sshastra_terminal_helper::protocol::{
    ClientFrame, Decoder, FrameError, Hello, HelperFrame, Mode, Size, Welcome, MAX_PAYLOAD,
};

fn encoded(frame: &impl Encode) -> Vec<u8> {
    let mut out = Vec::new();
    frame.put(&mut out);
    out
}

trait Encode {
    fn put(&self, out: &mut Vec<u8>);
}
impl Encode for ClientFrame {
    fn put(&self, out: &mut Vec<u8>) {
        self.encode(out)
    }
}
impl Encode for HelperFrame {
    fn put(&self, out: &mut Vec<u8>) {
        self.encode(out)
    }
}

#[test]
fn hello_has_the_documented_layout() {
    let hello = ClientFrame::Hello(Hello {
        version: 1,
        mode: Mode::Peek,
        from: 0x0102_0304_0506_0708,
        size: Size { cols: 80, rows: 24 },
    });
    let bytes = encoded(&hello);
    assert_eq!(
        bytes,
        [
            1, 15, 0, 0, 0, // kind HELLO, length 15
            1, 0, // version
            1, // peek
            8, 7, 6, 5, 4, 3, 2, 1, // from
            80, 0, 24, 0, // cols, rows
        ]
    );
    let mut decoder = Decoder::new();
    decoder.push(&bytes);
    assert_eq!(decoder.next_client(), Ok(Some(hello)));
    assert_eq!(decoder.next_client(), Ok(None));
}

#[test]
fn client_frames_round_trip() {
    let frames = [
        ClientFrame::Input(b"ls\r".to_vec()),
        ClientFrame::Resize(Size {
            cols: 120,
            rows: 40,
        }),
        ClientFrame::Ack(4096),
        ClientFrame::Terminate,
    ];
    assert_eq!(encoded(&frames[0]), [2, 3, 0, 0, 0, b'l', b's', b'\r']);
    assert_eq!(encoded(&frames[1]), [3, 4, 0, 0, 0, 120, 0, 40, 0]);
    assert_eq!(
        encoded(&frames[2]),
        [4, 8, 0, 0, 0, 0, 16, 0, 0, 0, 0, 0, 0]
    );
    assert_eq!(encoded(&frames[3]), [5, 0, 0, 0, 0]);

    let mut decoder = Decoder::new();
    for frame in &frames {
        decoder.push(&encoded(frame));
    }
    for frame in frames {
        assert_eq!(decoder.next_client(), Ok(Some(frame)));
    }
}

#[test]
fn helper_frames_round_trip() {
    let welcome = HelperFrame::Welcome(Welcome {
        version: 1,
        start: 2,
        oldest: 1,
        next: 3,
        pid: 0x0a0b0c0d,
        started_at: 1_700_000_000_000,
        attached_elsewhere: true,
    });
    let mut expected = vec![1, 39, 0, 0, 0, 1, 0];
    expected.extend([2, 0, 0, 0, 0, 0, 0, 0]);
    expected.extend([1, 0, 0, 0, 0, 0, 0, 0]);
    expected.extend([3, 0, 0, 0, 0, 0, 0, 0]);
    expected.extend([0x0d, 0x0c, 0x0b, 0x0a]);
    expected.extend(1_700_000_000_000u64.to_le_bytes());
    expected.push(1);
    assert_eq!(encoded(&welcome), expected);

    let output = HelperFrame::Output {
        offset: 5,
        bytes: b"hi".to_vec(),
    };
    assert_eq!(
        encoded(&output),
        [2, 10, 0, 0, 0, 5, 0, 0, 0, 0, 0, 0, 0, b'h', b'i']
    );
    let exit = HelperFrame::Exit(-1);
    assert_eq!(encoded(&exit), [3, 4, 0, 0, 0, 0xff, 0xff, 0xff, 0xff]);
    assert_eq!(encoded(&HelperFrame::TakenOver), [4, 0, 0, 0, 0]);
    let error = HelperFrame::Error("no".into());
    assert_eq!(encoded(&error), [5, 2, 0, 0, 0, b'n', b'o']);

    let mut decoder = Decoder::new();
    let frames = [welcome, output, exit, HelperFrame::TakenOver, error];
    for frame in &frames {
        decoder.push(&encoded(frame));
    }
    for frame in frames {
        assert_eq!(decoder.next_helper(), Ok(Some(frame)));
    }
    assert_eq!(decoder.next_helper(), Ok(None));
}

#[test]
fn a_frame_split_across_reads_waits_for_its_last_byte() {
    let bytes = encoded(&ClientFrame::Ack(7));
    let mut decoder = Decoder::new();
    for byte in &bytes[..bytes.len() - 1] {
        decoder.push(std::slice::from_ref(byte));
        assert_eq!(decoder.next_client(), Ok(None));
    }
    decoder.push(&bytes[bytes.len() - 1..]);
    assert_eq!(decoder.next_client(), Ok(Some(ClientFrame::Ack(7))));
}

#[test]
fn a_length_over_the_limit_is_refused_before_its_payload_arrives() {
    let mut decoder = Decoder::new();
    let too_long = (MAX_PAYLOAD as u32 + 1).to_le_bytes();
    decoder.push(&[2, too_long[0], too_long[1], too_long[2], too_long[3]]);
    assert_eq!(decoder.next_client(), Err(FrameError::TooLong));
}

#[test]
fn unknown_kinds_and_wrong_sizes_are_errors() {
    let mut decoder = Decoder::new();
    decoder.push(&[9, 0, 0, 0, 0]);
    assert_eq!(decoder.next_client(), Err(FrameError::UnknownKind(9)));

    let mut decoder = Decoder::new();
    decoder.push(&[3, 2, 0, 0, 0, 1, 2]);
    assert_eq!(decoder.next_client(), Err(FrameError::BadPayload(3)));
}

#[test]
fn a_hello_for_another_protocol_version_names_that_version() {
    let mut decoder = Decoder::new();
    decoder.push(&[1, 2, 0, 0, 0, 2, 0]);
    assert_eq!(
        decoder.next_client(),
        Err(FrameError::UnsupportedVersion(2))
    );
}

#[test]
fn input_longer_than_a_frame_is_sent_as_several() {
    let input: Vec<u8> = (0..MAX_PAYLOAD * 2 + 5).map(|i| i as u8).collect();
    let mut out = Vec::new();
    ClientFrame::Input(input.clone()).encode(&mut out);
    let mut decoder = Decoder::new();
    decoder.push(&out);
    let mut received = Vec::new();
    while let Some(frame) = decoder.next_client().unwrap() {
        let ClientFrame::Input(bytes) = frame else {
            panic!("{frame:?}");
        };
        assert!(bytes.len() <= MAX_PAYLOAD);
        received.extend(bytes);
    }
    assert_eq!(received, input);
}
