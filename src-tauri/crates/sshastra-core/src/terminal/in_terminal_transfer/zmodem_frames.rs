//! ZMODEM framing that the Terminal needs outside a running transfer:
//! finding the hex header `rz` / `sz` print to start one, in the shell's
//! raw output, and the bytes written to the shell during an upload.
//!
//! A hex header is `*` `*` CAN `B`, then 14 hex digits (the frame type, four
//! data bytes and a CRC-16 of those five bytes), then CR, LF (sometimes with
//! its high bit set) and XON. `sz` starts with `ZRQINIT` (type 0), after
//! printing `rz\r`; `rz` with `ZRINIT` (type 1), after printing
//! `rz waiting to receive.`. Text almost never holds CAN, and the CRC rules
//! out the rest.

use std::time::Duration;

use tokio::time::Instant;

/// ZMODEM's escape byte, which is also CAN.
pub(super) const ZDLE: u8 = 0x18;
const ZPAD: u8 = b'*';
const XON: u8 = 0x11;
const BS: u8 = 0x08;
/// What `sz` prints before its first header, for the screen to skip.
const SZ_PREFIX: &[u8] = b"rz\r";
/// The bytes after the first ZPAD up to the end of the hex digits.
const HEX_DIGITS: usize = 14;

/// Ten CAN, which make the other end give up, then ten backspaces to erase
/// them from a terminal that shows them (what lrzsz itself sends).
pub(crate) const ABORT: [u8; 20] = [
    ZDLE, ZDLE, ZDLE, ZDLE, ZDLE, ZDLE, ZDLE, ZDLE, ZDLE, ZDLE, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8,
];

/// Frame types this side looks for.
pub(super) const ZRQINIT: u8 = 0;
pub(super) const ZRINIT: u8 = 1;
pub(super) const ZSKIP: u8 = 5;
pub(super) const ZFIN: u8 = 8;

/// Which way a ZMODEM transfer goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Direction {
    /// `sz`: the Host sends, this app saves.
    Download,
    /// `rz`: the Host receives.
    Upload,
}

/// What a chunk of raw shell output turned out to be.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RawDetected {
    /// Output for the usual path to the screen.
    Plain(Vec<u8>),
    /// A transfer starts: `before` takes the usual path, `header` (the
    /// header that started it) and `after` go to the transfer.
    Start {
        before: Vec<u8>,
        direction: Direction,
        header: Vec<u8>,
        after: Vec<u8>,
    },
}

/// Looks for the header that starts a transfer in the shell's raw output.
#[derive(Default)]
pub(crate) struct ZmodemDetector {
    /// The end of the last chunk, held back as a possible header start.
    held: Vec<u8>,
    /// The last byte passed on was a ZPAD.
    star: bool,
    /// A transfer in replayed output is being dropped up to its end.
    skipping: bool,
    /// Until then headers are dropped, not acted on: what the program sent
    /// again before it read the end of the transfer just over.
    quiet_until: Option<Instant>,
    /// In that time, the last byte dropped was part of the program's answer
    /// to a cancel (CANs, then backspaces), which may go on in the next chunk.
    in_cancel: bool,
    /// A lone trailing CAN at the end of a quiet-window chunk, held one chunk
    /// to see if the next chunk starts with another CAN (a split cancel burst).
    pending_can: bool,
}

/// How long after a transfer ends the program's resent headers are dropped.
const QUIET_AFTER_END: Duration = Duration::from_secs(2);

impl ZmodemDetector {
    /// Takes the next chunk of raw output. `replaying` output (a restarted
    /// app's replay of a Durable Terminal) never starts a transfer: its
    /// framing is dropped instead. Without `allowed` (tmux view) output
    /// passes unchanged.
    pub(crate) fn feed(&mut self, bytes: Vec<u8>, replaying: bool, allowed: bool) -> RawDetected {
        // Fast zero-copy path for ordinary output with no ZMODEM sentinels.
        if allowed
            && self.held.is_empty()
            && !self.skipping
            && !self.star
            && !self.in_cancel
            && !self.pending_can
            && self.quiet_until.is_none_or(|until| Instant::now() >= until)
            && !bytes.contains(&ZDLE)
            && !bytes.ends_with(b"*")
            && !bytes.ends_with(b"r")
            && !bytes.ends_with(b"rz")
            && !bytes.ends_with(SZ_PREFIX)
        {
            return RawDetected::Plain(bytes);
        }
        let mut buf = std::mem::take(&mut self.held);
        if std::mem::take(&mut self.pending_can) {
            buf.push(ZDLE);
        }
        buf.extend_from_slice(&bytes);
        if !allowed {
            self.pass(&buf);
            return RawDetected::Plain(buf);
        }
        if !replaying {
            self.skipping = false;
            if self.quiet_until.is_some_and(|until| Instant::now() < until) {
                buf = self.without_cancel_answer(buf);
            } else {
                self.in_cancel = false;
            }
        }
        let mut shown = Vec::new();
        let mut rest = buf;
        loop {
            if self.skipping {
                match end_of_transfer(&rest) {
                    Some(end) => {
                        rest.drain(..end);
                        self.skipping = false;
                    }
                    None => {
                        // Keep a possible split end marker.
                        let keep = rest.len().saturating_sub(HEX_DIGITS + 4);
                        rest.drain(..keep);
                        self.held = rest;
                        return RawDetected::Plain(shown);
                    }
                }
            }
            match self.find(&rest, shown.last().copied()) {
                Found::Header {
                    start,
                    end,
                    kind,
                    stars,
                } => {
                    let quiet = self.quiet_until.is_some_and(|until| Instant::now() < until);
                    let mut start = start;
                    if kind == ZRQINIT && rest[..start].ends_with(SZ_PREFIX) {
                        start -= SZ_PREFIX.len();
                    }
                    let after = end + trailer_len(&rest[end..]);
                    if quiet || replaying {
                        shown.extend_from_slice(&rest[..start]);
                        rest.drain(..after);
                        self.skipping = replaying;
                        continue;
                    }
                    let direction = if kind == ZRQINIT {
                        Direction::Download
                    } else {
                        Direction::Upload
                    };
                    // The header as it was sent, with both ZPADs.
                    let mut header = vec![ZPAD; 2 - stars];
                    header.extend_from_slice(&rest[end - HEX_DIGITS - 2 - stars..end]);
                    shown.extend_from_slice(&rest[..start]);
                    let after = rest.split_off(after);
                    self.star = false;
                    return RawDetected::Start {
                        before: shown,
                        direction,
                        header,
                        after,
                    };
                }
                Found::Partial { start } => {
                    let mut start = start;
                    if rest[..start].ends_with(SZ_PREFIX) {
                        start -= SZ_PREFIX.len();
                    }
                    self.held = rest.split_off(start);
                    shown.extend_from_slice(&rest);
                    self.pass(&shown);
                    return RawDetected::Plain(shown);
                }
                Found::Nothing => {
                    let mut keep = rest.len();
                    if rest.ends_with(SZ_PREFIX) {
                        keep -= SZ_PREFIX.len();
                    } else if rest.ends_with(b"rz\r*") {
                        keep -= SZ_PREFIX.len() + 1;
                    } else if rest.ends_with(b"rz\r**") {
                        keep -= SZ_PREFIX.len() + 2;
                    }
                    self.held = rest.split_off(keep);
                    shown.extend_from_slice(&rest);
                    self.pass(&shown);
                    return RawDetected::Plain(shown);
                }
            }
        }
    }

    /// Output held back as a possible header start, for the screen: the
    /// shell's output stops here.
    pub(crate) fn take_held(&mut self) -> Vec<u8> {
        let mut held = std::mem::take(&mut self.held);
        if std::mem::take(&mut self.pending_can) {
            held.push(ZDLE);
        }
        if self.skipping {
            return Vec::new();
        }
        self.pass(&held);
        held
    }

    /// A transfer has ended: for a while, headers the program sent before it
    /// read the end are dropped.
    pub(crate) fn ended(&mut self) {
        self.quiet_until = Some(Instant::now() + QUIET_AFTER_END);
    }

    /// Drops what lrzsz prints when it is cancelled (ten CANs, then ten
    /// backspaces) from output that comes just after a transfer ended, so a
    /// late answer to the cancel never reaches the screen.
    /// A single CAN is a header's ZDLE and stays; a run of them is the answer.
    fn without_cancel_answer(&mut self, bytes: Vec<u8>) -> Vec<u8> {
        let mut kept = Vec::with_capacity(bytes.len());
        let mut at = 0;
        while at < bytes.len() {
            let byte = bytes[at];
            if byte == ZDLE {
                let run = bytes[at..].iter().take_while(|&&b| b == ZDLE).count();
                if run >= 2 || self.in_cancel {
                    self.in_cancel = true;
                } else if at + 1 == bytes.len()
                    && kept.last().copied().or(self.star.then_some(ZPAD)) != Some(ZPAD)
                {
                    // A lone trailing CAN not preceded by ZPAD may be the start of a
                    // chunk-split cancel burst; wait for the next chunk to decide.
                    self.pending_can = true;
                } else {
                    self.in_cancel = false;
                    kept.push(byte);
                }
                at += run;
                continue;
            }
            if byte == BS && self.in_cancel {
                at += 1;
                continue;
            }
            self.in_cancel = false;
            kept.push(byte);
            at += 1;
        }
        kept
    }

    fn pass(&mut self, shown: &[u8]) {
        if let Some(&last) = shown.last() {
            self.star = last == ZPAD;
        }
    }

    /// The first header that may start a transfer in `bytes`, whose first
    /// byte follows `previous` (or the last byte passed on).
    fn find(&self, bytes: &[u8], previous: Option<u8>) -> Found {
        let star_before = |at: usize| match at {
            0 => previous.map_or(self.star, |byte| byte == ZPAD),
            at => bytes[at - 1] == ZPAD,
        };
        let mut from = 0;
        while let Some(can) = bytes[from..]
            .iter()
            .position(|&b| b == ZDLE)
            .map(|i| i + from)
        {
            from = can + 1;
            if !star_before(can) {
                continue;
            }
            let stars = if can >= 2 && bytes[can - 2] == ZPAD {
                2
            } else {
                1
            };
            let start = can.saturating_sub(stars);
            match parse_hex(&bytes[can..]) {
                Parse::Header(kind) if kind == ZRQINIT || kind == ZRINIT => {
                    let stars = stars.min(can);
                    return Found::Header {
                        start,
                        end: can + 2 + HEX_DIGITS,
                        kind,
                        stars,
                    };
                }
                Parse::Incomplete => return Found::Partial { start },
                _ => {}
            }
        }
        Found::Nothing
    }
}

enum Found {
    Header {
        /// The first ZPAD of the header in the chunk.
        start: usize,
        /// After its hex digits.
        end: usize,
        kind: u8,
        /// How many of its ZPADs are in the chunk.
        stars: usize,
    },
    /// A possible header whose end has not arrived, from here.
    Partial {
        start: usize,
    },
    Nothing,
}

#[derive(Debug, PartialEq, Eq)]
enum Parse {
    /// A whole header of this frame type, its CRC right.
    Header(u8),
    /// What there is could be the start of a header.
    Incomplete,
    No,
}

/// Parses a hex header from its CAN on.
fn parse_hex(bytes: &[u8]) -> Parse {
    debug_assert_eq!(bytes.first(), Some(&ZDLE));
    match bytes.get(1) {
        None => return Parse::Incomplete,
        Some(b'B') => {}
        Some(_) => return Parse::No,
    }
    let digits = &bytes[2..bytes.len().min(2 + HEX_DIGITS)];
    if !digits.iter().all(u8::is_ascii_hexdigit) {
        return Parse::No;
    }
    if digits.len() < HEX_DIGITS {
        return Parse::Incomplete;
    }
    let mut values = [0u8; 7];
    for (value, pair) in values.iter_mut().zip(digits.chunks(2)) {
        let text = std::str::from_utf8(pair).expect("hex digits are ASCII");
        *value = u8::from_str_radix(text, 16).expect("checked hex digits");
    }
    let crc = u16::from_be_bytes([values[5], values[6]]);
    if crc16(&values[..5]) == crc {
        Parse::Header(values[0])
    } else {
        Parse::No
    }
}

/// CRC-16/XMODEM, as hex headers carry it.
fn crc16(bytes: &[u8]) -> u16 {
    let mut crc: u16 = 0;
    for &byte in bytes {
        crc ^= u16::from(byte) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 {
                (crc << 1) ^ 0x1021
            } else {
                crc << 1
            };
        }
    }
    crc
}

/// The length of a hex header's line trailer at the start of `bytes`.
fn trailer_len(bytes: &[u8]) -> usize {
    bytes
        .iter()
        .take(3)
        .take_while(|&&b| matches!(b, b'\r' | b'\n' | 0x8a | 0x8d | XON))
        .count()
}

/// Every whole hex header in `bytes` (with its ZPADs before it), as its
/// range without the trailer and its frame type.
pub(super) fn hex_headers(bytes: &[u8]) -> Vec<(usize, usize, u8)> {
    let mut found = Vec::new();
    let mut from = 0;
    while let Some(can) = bytes[from..]
        .iter()
        .position(|&b| b == ZDLE)
        .map(|i| i + from)
    {
        from = can + 1;
        if can == 0 || bytes[can - 1] != ZPAD {
            continue;
        }
        if let Parse::Header(kind) = parse_hex(&bytes[can..]) {
            let start = if can >= 2 && bytes[can - 2] == ZPAD {
                can - 2
            } else {
                can - 1
            };
            let end = can + 2 + HEX_DIGITS;
            found.push((start, end, kind));
            from = end;
        }
    }
    found
}

/// `bytes` without the headers that start a transfer (and their trailers,
/// and the `rz\r` before a `ZRQINIT`): output a program printed while it
/// waited, given back to the screen once the transfer was turned down.
pub(crate) fn without_start_headers(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    for (start, end, kind) in hex_headers(bytes) {
        if kind != ZRQINIT && kind != ZRINIT || start < at {
            continue;
        }
        let mut cut = start;
        if kind == ZRQINIT && bytes[at..start].ends_with(SZ_PREFIX) {
            cut -= SZ_PREFIX.len();
        }
        out.extend_from_slice(&bytes[at..cut]);
        at = end + trailer_len(&bytes[end..]);
    }
    out.extend_from_slice(&bytes[at..]);
    out
}

/// Where a transfer in `bytes` ends: after `ZFIN` (and the sender's `OO`),
/// or after five CAN in a row (a cancel).
fn end_of_transfer(bytes: &[u8]) -> Option<usize> {
    let fin = hex_headers(bytes)
        .into_iter()
        .find(|&(_, _, kind)| kind == ZFIN)
        .map(|(_, end, _)| {
            let mut end = end + trailer_len(&bytes[end..]);
            if bytes[end..].starts_with(b"OO") {
                end += 2;
            }
            end
        });
    let cancel = bytes
        .windows(5)
        .position(|window| window.iter().all(|&b| b == ZDLE))
        .map(|at| {
            let mut end = at;
            while bytes.get(end).is_some_and(|&b| b == ZDLE || b == 8) {
                end += 1;
            }
            end
        });
    match (fin, cancel) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
    }
}

/// Bytes the sender writes, made safe for an `ssh` typed on a Jump host:
/// it reads `~` after a line break as its escape character (`\n~.` would
/// close its Connection). Every raw LF that comes before a `~`, or ends the
/// write without being a hex header's trailer, goes as ZDLE `J`, which
/// every receiver reads as LF. A hex header's LF is followed by XON or by
/// the next frame, never by `~`.
pub(super) fn escape_line_breaks(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len() + 8);
    let last = bytes.len().saturating_sub(1);
    let trailing_ok = bytes.ends_with(b"\r\n")
        && hex_headers(bytes)
            .last()
            .is_some_and(|&(_, end, _)| end + 2 == bytes.len());
    for (i, &byte) in bytes.iter().enumerate() {
        let escape = byte == b'\n'
            && match bytes.get(i + 1) {
                Some(&next) => next == b'~',
                None => i == last && !trailing_ok,
            };
        if escape {
            out.extend_from_slice(&[ZDLE, b'J']);
        } else {
            out.push(byte);
        }
    }
    out
}

/// What may go to the screen of `bytes`, output after a transfer was
/// cancelled: the part after the last byte that looks like protocol
/// (control characters other than the ones text uses, or bytes that are
/// not UTF-8).
pub(crate) fn text_after_protocol(bytes: &[u8]) -> Vec<u8> {
    let mut cut = 0;
    let mut at = 0;
    for chunk in bytes.utf8_chunks() {
        for (i, ch) in chunk.valid().char_indices() {
            let byte = ch as u32;
            let text = !(byte < 0x20 || byte == 0x7f)
                || matches!(ch, '\t' | '\n' | '\r' | '\x1b' | '\x07' | '\x08');
            if !text {
                cut = at + i + ch.len_utf8();
            }
        }
        at += chunk.valid().len() + chunk.invalid().len();
        if !chunk.invalid().is_empty() {
            cut = at;
        }
    }
    bytes[cut..].to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The ZRINIT header a receiver sends first, as the crate writes it.
    fn zrinit() -> Vec<u8> {
        let mut receiver = zmodem2::Receiver::new().unwrap();
        match receiver.poll() {
            zmodem2::Action::WriteWire(bytes) => bytes.to_vec(),
            action => panic!("{action:?}"),
        }
    }

    /// The ZRQINIT header a sender sends first.
    fn zrqinit() -> Vec<u8> {
        let mut sender = zmodem2::Sender::new().unwrap();
        match sender.poll() {
            zmodem2::Action::WriteWire(bytes) => bytes.to_vec(),
            action => panic!("{action:?}"),
        }
    }

    fn header_only(bytes: &[u8]) -> Vec<u8> {
        bytes[..4 + HEX_DIGITS].to_vec()
    }

    #[test]
    fn crc_matches_the_headers_written() {
        assert_eq!(hex_headers(&zrinit()), [(0, 18, ZRINIT)]);
        assert_eq!(hex_headers(&zrqinit()), [(0, 18, ZRQINIT)]);
        // lrzsz's own ZRINIT, with LF | 0x80.
        let lrzsz = b"**\x18B0100000023be50\r\x8a\x11";
        assert_eq!(hex_headers(lrzsz), [(0, 18, ZRINIT)]);
    }

    #[test]
    fn output_without_a_header_passes_unchanged() {
        let mut detector = ZmodemDetector::default();
        let text = "ls **/*.rs\r\n\x18 cancel \x18B0 no\r\n$ "
            .as_bytes()
            .to_vec();
        assert_eq!(
            detector.feed(text.clone(), false, true),
            RawDetected::Plain(text)
        );
    }

    #[test]
    fn sz_starts_a_download_and_its_rz_line_is_hidden() {
        let mut detector = ZmodemDetector::default();
        let chunk = [b"$ sz a\r\n".as_slice(), b"rz\r", &zrqinit(), b"more"].concat();
        assert_eq!(
            detector.feed(chunk, false, true),
            RawDetected::Start {
                before: b"$ sz a\r\n".to_vec(),
                direction: Direction::Download,
                header: header_only(&zrqinit()),
                after: b"more".to_vec(),
            }
        );
    }

    #[test]
    fn rz_starts_an_upload() {
        let mut detector = ZmodemDetector::default();
        let lrzsz = b"rz waiting to receive.**\x18B0100000023be50\r\x8a\x11";
        match detector.feed(lrzsz.to_vec(), false, true) {
            RawDetected::Start {
                before,
                direction,
                after,
                ..
            } => {
                assert_eq!(before, b"rz waiting to receive.");
                assert_eq!(direction, Direction::Upload);
                assert!(after.is_empty());
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_header_split_at_any_byte_is_found() {
        let output = [b"$ sz a\r\n".as_slice(), b"rz\r", &zrqinit()].concat();
        for split in 1..output.len() {
            let mut detector = ZmodemDetector::default();
            let mut screen = Vec::new();
            let mut found = None;
            for chunk in [&output[..split], &output[split..]] {
                // Once a transfer starts, it takes the output.
                if found.is_some() {
                    break;
                }
                match detector.feed(chunk.to_vec(), false, true) {
                    RawDetected::Plain(bytes) => screen.extend(bytes),
                    RawDetected::Start {
                        before,
                        direction,
                        header,
                        ..
                    } => {
                        screen.extend(before);
                        found = Some((direction, header));
                    }
                }
            }
            assert_eq!(
                found,
                Some((Direction::Download, header_only(&zrqinit()))),
                "split at {split}"
            );
            // A split inside `rz\r` shows it (a trailing `r` is not held:
            // it may be a typed key's echo); the progress line overwrites it.
            let shown: &[u8] = if (9..11).contains(&split) {
                b"$ sz a\r\nrz\r"
            } else {
                b"$ sz a\r\n"
            };
            assert_eq!(screen, shown, "split at {split}");
        }
    }

    #[test]
    fn a_header_with_a_bad_crc_is_text() {
        let mut detector = ZmodemDetector::default();
        let bad = b"**\x18B0100000023be51\r\n".to_vec();
        assert_eq!(
            detector.feed(bad.clone(), false, true),
            RawDetected::Plain(bad)
        );
    }

    #[test]
    fn a_header_in_tmux_control_mode_output_is_left_alone() {
        let mut detector = ZmodemDetector::default();
        // tmux -CC escapes CAN in `%output` lines; and in tmux view the
        // stage is not asked at all.
        let line = b"%output %1 rz\\015**\\030B00000000000000\\015\\212\\021\n".to_vec();
        assert_eq!(
            detector.feed(line.clone(), false, true),
            RawDetected::Plain(line)
        );
        let raw = zrinit();
        assert_eq!(
            detector.feed(raw.clone(), false, false),
            RawDetected::Plain(raw)
        );
    }

    #[test]
    fn a_replayed_transfer_is_dropped_up_to_its_end() {
        let mut detector = ZmodemDetector::default();
        let fin = b"**\x18B0800000000022d\r\n";
        assert_eq!(hex_headers(fin), [(0, 18, ZFIN)]);
        let replay = [
            b"$ sz a\r\nrz\r".as_slice(),
            &zrqinit(),
            b"\x18binary \x18h data",
        ]
        .concat();
        assert_eq!(
            detector.feed(replay, true, true),
            RawDetected::Plain(b"$ sz a\r\n".to_vec())
        );
        let end = [b"more \x18i data".as_slice(), fin, b"OO$ "].concat();
        assert_eq!(
            detector.feed(end, true, true),
            RawDetected::Plain(b"$ ".to_vec())
        );
    }

    #[test]
    fn headers_sent_again_after_a_transfer_ended_are_dropped() {
        let mut detector = ZmodemDetector::default();
        detector.ended();
        let chunk = [zrqinit().as_slice(), b"$ "].concat();
        assert_eq!(
            detector.feed(chunk, false, true),
            RawDetected::Plain(b"$ ".to_vec())
        );
    }

    #[test]
    fn the_programs_answer_to_a_cancel_is_dropped_after_a_transfer_ended() {
        let mut detector = ZmodemDetector::default();
        detector.ended();
        let chunk = [b"x".as_slice(), &[ZDLE; 10], &[BS; 4]].concat();
        assert_eq!(
            detector.feed(chunk, false, true),
            RawDetected::Plain(b"x".to_vec())
        );
        // The rest of the backspaces come in the next chunk.
        let next = [[BS; 6].as_slice(), b"shown-42\r\n\x08"].concat();
        assert_eq!(
            detector.feed(next, false, true),
            RawDetected::Plain(b"shown-42\r\n\x08".to_vec())
        );
    }

    #[test]
    fn cancel_bytes_pass_when_no_transfer_just_ended() {
        let mut detector = ZmodemDetector::default();
        let chunk = [b"a".as_slice(), &[ZDLE; 10], &[BS]].concat();
        assert_eq!(
            detector.feed(chunk.clone(), false, true),
            RawDetected::Plain(chunk)
        );
    }

    #[test]
    fn start_headers_are_taken_out_of_output_given_back() {
        let waited = [b"rz\r".as_slice(), &zrqinit(), b"shown", &zrqinit(), b"$ "].concat();
        assert_eq!(without_start_headers(&waited), b"shown$ ");
    }

    #[test]
    fn a_line_break_before_a_tilde_is_escaped() {
        assert_eq!(
            escape_line_breaks(b"a\n~.b\n~~c\nd"),
            b"a\x18J~.b\x18J~~c\nd"
        );
        // The next write may start with `~`.
        assert_eq!(escape_line_breaks(b"data\n"), b"data\x18J");
        // A hex header's trailer stays as it is.
        let fin = b"**\x18B0800000000022d\r\n";
        assert_eq!(escape_line_breaks(fin), fin);
        let zrq = zrqinit();
        assert_eq!(escape_line_breaks(&zrq), zrq);
    }

    #[test]
    fn only_text_after_protocol_is_kept() {
        assert_eq!(
            text_after_protocol(b"\x18h\x01\xff\xfe\x11tester@ssh:~$ "),
            b"tester@ssh:~$ "
        );
        assert_eq!(
            text_after_protocol("\x1b[32m好\x1b[0m $ ".as_bytes()),
            "\x1b[32m好\x1b[0m $ ".as_bytes()
        );
    }
}
