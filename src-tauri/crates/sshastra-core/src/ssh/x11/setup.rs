//! The first message of an X11 connection (X Window System Protocol,
//! Appendix B, "Connection Setup"): checking the fake cookie the server was
//! given, putting this computer's own in its place, and refusing.

use super::{FakeCookie, COOKIE_LENGTH};

/// The one X11 authentication method forwarded.
pub(super) const PROTOCOL: &str = "MIT-MAGIC-COOKIE-1";
/// The part of a setup message with the lengths of the rest.
pub(super) const HEADER_LENGTH: usize = 12;
/// The rest of a setup message that carries a fake cookie: the method's
/// name, padded to 4 bytes, and the cookie.
pub(super) const REST_LENGTH: usize = padded(PROTOCOL.len()) + padded(COOKIE_LENGTH);

const fn padded(length: usize) -> usize {
    length.next_multiple_of(4)
}

/// The byte order the X11 client uses for every number on this connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ByteOrder {
    Big,
    Little,
}

impl ByteOrder {
    fn read(self, bytes: [u8; 2]) -> u16 {
        match self {
            Self::Big => u16::from_be_bytes(bytes),
            Self::Little => u16::from_le_bytes(bytes),
        }
    }

    fn write(self, value: u16) -> [u8; 2] {
        match self {
            Self::Big => value.to_be_bytes(),
            Self::Little => value.to_le_bytes(),
        }
    }
}

/// The byte order `header` declares, or `None` if it does not start an X11
/// connection.
pub(super) fn byte_order(header: &[u8; HEADER_LENGTH]) -> Option<ByteOrder> {
    match header[0] {
        b'B' => Some(ByteOrder::Big),
        b'l' => Some(ByteOrder::Little),
        _ => None,
    }
}

/// Whether [`REST_LENGTH`] more bytes complete this message: only then can
/// it carry a fake cookie, and nothing else is ever read.
pub(super) fn carries_a_cookie(order: ByteOrder, header: &[u8; HEADER_LENGTH]) -> bool {
    usize::from(order.read([header[6], header[7]])) == PROTOCOL.len()
        && usize::from(order.read([header[8], header[9]])) == COOKIE_LENGTH
}

/// The cookie in the rest of a message that [`carries_a_cookie`], if it
/// names the forwarded method.
pub(super) fn offered_cookie(rest: &[u8; REST_LENGTH]) -> Option<FakeCookie> {
    let (name, cookie) = rest.split_at(padded(PROTOCOL.len()));
    if &name[..PROTOCOL.len()] != PROTOCOL.as_bytes() {
        return None;
    }
    cookie.first_chunk().copied().map(FakeCookie)
}

/// The setup message for this computer's X server: `header`'s versions with
/// `cookie` (from an Xauthority entry, so its length fits), or without any
/// authentication, as a local program without a cookie sends it. Nothing of
/// the server's own authentication is kept.
pub(super) fn with_cookie(
    order: ByteOrder,
    header: &[u8; HEADER_LENGTH],
    cookie: Option<&[u8]>,
) -> Vec<u8> {
    let (name, data) = match cookie {
        Some(data) => (PROTOCOL.as_bytes(), data),
        None => (&[][..], &[][..]),
    };
    let mut message = Vec::with_capacity(HEADER_LENGTH + padded(name.len()) + padded(data.len()));
    message.extend_from_slice(&[header[0], 0]);
    message.extend_from_slice(&header[2..6]);
    message.extend_from_slice(&order.write(name.len() as u16));
    message.extend_from_slice(&order.write(data.len() as u16));
    message.extend_from_slice(&[0, 0]);
    for field in [name, data] {
        message.extend_from_slice(field);
        message.resize(padded(message.len()), 0);
    }
    message
}

/// The answer of an X server that refuses the connection. Programs print
/// `reason`, so the user reads it in the Terminal.
pub(super) fn refusal(order: ByteOrder, reason: &'static str) -> Vec<u8> {
    let reason = &reason.as_bytes()[..reason.len().min(usize::from(u8::MAX))];
    let mut message = vec![0, reason.len() as u8];
    message.extend_from_slice(&order.write(11));
    message.extend_from_slice(&order.write(0));
    message.extend_from_slice(&order.write((padded(reason.len()) / 4) as u16));
    message.extend_from_slice(reason);
    message.resize(padded(message.len()), 0);
    message
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A client's setup message, written out by hand from the protocol.
    fn message(order: ByteOrder, name: &[u8], data: &[u8]) -> Vec<u8> {
        let mut out = vec![if order == ByteOrder::Big { b'B' } else { b'l' }, 0];
        for value in [11, 0, name.len() as u16, data.len() as u16, 0] {
            out.extend(order.write(value));
        }
        for field in [name, data] {
            out.extend(field);
            while out.len() % 4 != 0 {
                out.push(0);
            }
        }
        out
    }

    fn header(message: &[u8]) -> [u8; HEADER_LENGTH] {
        *message.first_chunk().unwrap()
    }

    const COOKIE: [u8; COOKIE_LENGTH] = *b"0123456789abcdef";

    #[test]
    fn finds_the_cookie_in_either_byte_order() {
        for order in [ByteOrder::Big, ByteOrder::Little] {
            let sent = message(order, PROTOCOL.as_bytes(), &COOKIE);
            let header = header(&sent);
            assert_eq!(byte_order(&header), Some(order));
            assert!(carries_a_cookie(order, &header));
            assert_eq!(sent.len(), HEADER_LENGTH + REST_LENGTH);
            let rest = sent[HEADER_LENGTH..].first_chunk().unwrap();
            assert!(offered_cookie(rest).unwrap().same(&FakeCookie(COOKIE)));
        }
    }

    #[test]
    fn refuses_other_methods_and_lengths_before_reading_them() {
        let order = ByteOrder::Little;
        for (name, data) in [
            (&b""[..], &b""[..]),
            (PROTOCOL.as_bytes(), &COOKIE[..15]),
            (PROTOCOL.as_bytes(), &[0; 17]),
            (PROTOCOL.as_bytes(), &[0; 60_000]),
            (b"MIT-MAGIC-COOKIE-10", &COOKIE),
            (b"XDM-AUTHORIZATION-1", &COOKIE),
        ] {
            assert!(!carries_a_cookie(
                order,
                &header(&message(order, name, data))
            ));
        }
        // The right lengths, but another method's name.
        let other = message(order, b"XIT-MAGIC-COOKIE-1", &COOKIE);
        assert!(carries_a_cookie(order, &header(&other)));
        assert!(offered_cookie(other[HEADER_LENGTH..].first_chunk().unwrap()).is_none());
        // The lengths count in the byte order the message declares.
        let swapped = message(ByteOrder::Big, PROTOCOL.as_bytes(), &COOKIE);
        assert!(!carries_a_cookie(ByteOrder::Little, &header(&swapped)));
    }

    #[test]
    fn only_b_and_l_start_an_x11_connection() {
        for first in 0..=u8::MAX {
            let mut bytes = [0; HEADER_LENGTH];
            bytes[0] = first;
            assert_eq!(byte_order(&bytes).is_some(), matches!(first, b'B' | b'l'));
        }
    }

    #[test]
    fn puts_the_real_cookie_in_place_of_the_fake_one() {
        for order in [ByteOrder::Big, ByteOrder::Little] {
            let sent = message(order, PROTOCOL.as_bytes(), &COOKIE);
            for real in [&b"the real cookie!"[..], b"odd", &[7; 300]] {
                assert_eq!(
                    with_cookie(order, &header(&sent), Some(real)),
                    message(order, PROTOCOL.as_bytes(), real)
                );
            }
        }
    }

    #[test]
    fn a_display_without_a_cookie_gets_a_message_without_authentication() {
        let order = ByteOrder::Big;
        let sent = message(order, PROTOCOL.as_bytes(), &COOKIE);
        assert_eq!(
            with_cookie(order, &header(&sent), None),
            message(order, b"", b"")
        );
    }

    #[test]
    fn unused_bytes_of_the_server_never_reach_the_display() {
        let mut sent = message(ByteOrder::Little, PROTOCOL.as_bytes(), &COOKIE);
        for unused in [1, 10, 11] {
            sent[unused] = 0xff;
        }
        assert_eq!(
            with_cookie(ByteOrder::Little, &header(&sent), None),
            message(ByteOrder::Little, b"", b"")
        );
    }

    #[test]
    fn a_refusal_is_an_x_servers_failed_reply() {
        assert_eq!(
            refusal(ByteOrder::Big, "Hello"),
            [0, 5, 0, 11, 0, 0, 0, 2, b'H', b'e', b'l', b'l', b'o', 0, 0, 0]
        );
        assert_eq!(
            refusal(ByteOrder::Little, "Stop"),
            [0, 4, 11, 0, 0, 0, 1, 0, b'S', b't', b'o', b'p']
        );
    }
}
