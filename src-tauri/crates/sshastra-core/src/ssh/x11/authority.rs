//! This computer's own X11 cookie, from the Xauthority file `xauth` keeps:
//! entries of a big-endian family, then an address, a display number, a
//! method name and its data, each with a 16-bit length before it (Xau(3)).

use std::io;
use std::net::IpAddr;
use std::path::Path;

use tokio::io::AsyncReadExt;
use zeroize::Zeroizing;

use super::setup::PROTOCOL;

/// Xauthority files hold a few short entries.
const MAX_FILE_BYTES: u64 = 1024 * 1024;

const FAMILY_INTERNET: u16 = 0;
const FAMILY_INTERNET_6: u16 = 6;
/// A display on the machine named by the address, however it is reached.
const FAMILY_LOCAL: u16 = 256;
const FAMILY_WILD: u16 = 0xffff;

struct Entry<'a> {
    family: u16,
    address: &'a [u8],
    number: &'a [u8],
    name: &'a [u8],
    data: &'a [u8],
}

/// The next entry of `rest`, or `None` at its end or where it breaks off.
fn next_entry<'a>(rest: &mut &'a [u8]) -> Option<Entry<'a>> {
    let family = u16::from_be_bytes(*take(rest, 2)?.first_chunk()?);
    let mut field = || {
        let length = u16::from_be_bytes(*take(rest, 2)?.first_chunk()?);
        take(rest, length.into())
    };
    Some(Entry {
        family,
        address: field()?,
        number: field()?,
        name: field()?,
        data: field()?,
    })
}

fn take<'a>(rest: &mut &'a [u8], length: usize) -> Option<&'a [u8]> {
    let (taken, left) = rest.split_at_checked(length)?;
    *rest = left;
    Some(taken)
}

/// The cookie in `file` for display `number` of the X server at `address`
/// (`None`: over a Unix socket), on this machine named `hostname` when it is
/// local. The first match counts, as for any other X11 program.
fn find(
    mut file: &[u8],
    number: u32,
    address: Option<IpAddr>,
    hostname: &[u8],
) -> Option<Zeroizing<Vec<u8>>> {
    let number = number.to_string();
    let local = address.is_none_or(|address| address.is_loopback());
    std::iter::from_fn(|| next_entry(&mut file))
        .find(|entry| {
            let here = match (entry.family, address) {
                (FAMILY_WILD, _) => true,
                (FAMILY_LOCAL, _) => local && entry.address == hostname,
                (FAMILY_INTERNET, Some(IpAddr::V4(ip))) => entry.address == ip.octets(),
                (FAMILY_INTERNET_6, Some(IpAddr::V6(ip))) => entry.address == ip.octets(),
                _ => false,
            };
            here && (entry.number.is_empty() || entry.number == number.as_bytes())
                && entry.name == PROTOCOL.as_bytes()
        })
        .map(|entry| Zeroizing::new(entry.data.to_vec()))
}

/// The cookie the Xauthority file at `path` has for display `number` of the
/// X server at `address`. `None` when it has none or cannot be read: the X
/// server then decides, as for a local program without a cookie.
pub(super) async fn cookie(
    path: &Path,
    number: u32,
    address: Option<IpAddr>,
) -> Option<Zeroizing<Vec<u8>>> {
    match read(path).await {
        Ok(file) => find(&file, number, address, &hostname()),
        Err(error) => {
            if error.kind() != io::ErrorKind::NotFound {
                log::warn!("x11 step=authority result={:?}", error.kind());
            }
            None
        }
    }
}

async fn read(path: &Path) -> io::Result<Zeroizing<Vec<u8>>> {
    let mut file = tokio::fs::File::open(path).await?.take(MAX_FILE_BYTES);
    let mut bytes = Zeroizing::new(Vec::new());
    file.read_to_end(&mut bytes).await?;
    Ok(bytes)
}

/// This machine's name, as `xauth` writes it into local entries.
fn hostname() -> Vec<u8> {
    #[cfg(unix)]
    return rustix::system::uname().nodename().to_bytes().to_vec();
    #[cfg(not(unix))]
    std::env::var("COMPUTERNAME")
        .unwrap_or_default()
        .into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    const COOKIE: &[u8] = b"MIT-MAGIC-COOKIE-1";

    fn entry(family: u16, address: &[u8], number: &str, name: &[u8], data: &[u8]) -> Vec<u8> {
        let mut out = family.to_be_bytes().to_vec();
        for field in [address, number.as_bytes(), name, data] {
            out.extend((field.len() as u16).to_be_bytes());
            out.extend(field);
        }
        out
    }

    fn found(file: &[u8], number: u32, address: Option<&str>) -> Option<Vec<u8>> {
        let address = address.map(|address| address.parse().unwrap());
        find(file, number, address, b"desk").map(|cookie| cookie.to_vec())
    }

    #[test]
    fn a_local_entry_serves_the_unix_socket_and_loopback() {
        let file = [
            entry(FAMILY_LOCAL, b"other", "0", COOKIE, b"other machine"),
            entry(FAMILY_LOCAL, b"desk", "1", COOKIE, b"other display"),
            entry(FAMILY_LOCAL, b"desk", "0", b"XDM-AUTHORIZATION-1", b"xdm"),
            entry(FAMILY_LOCAL, b"desk", "0", COOKIE, b"right"),
            entry(FAMILY_LOCAL, b"desk", "0", COOKIE, b"later"),
        ]
        .concat();
        for address in [None, Some("127.0.0.1"), Some("::1")] {
            assert_eq!(found(&file, 0, address).unwrap(), b"right", "{address:?}");
        }
        assert_eq!(found(&file, 1, None).unwrap(), b"other display");
        assert_eq!(found(&file, 2, None), None);
        assert_eq!(found(&file, 0, Some("192.0.2.7")), None);
    }

    #[test]
    fn an_address_entry_serves_only_that_address() {
        let file = [
            entry(FAMILY_INTERNET, &[192, 0, 2, 7], "0", COOKIE, b"v4"),
            entry(
                FAMILY_INTERNET_6,
                &"2001:db8::7"
                    .parse::<std::net::Ipv6Addr>()
                    .unwrap()
                    .octets(),
                "0",
                COOKIE,
                b"v6",
            ),
        ]
        .concat();
        assert_eq!(found(&file, 0, Some("192.0.2.7")).unwrap(), b"v4");
        assert_eq!(found(&file, 0, Some("2001:db8::7")).unwrap(), b"v6");
        assert_eq!(found(&file, 0, Some("192.0.2.8")), None);
        assert_eq!(found(&file, 0, None), None);
    }

    #[test]
    fn wild_and_numberless_entries_match_as_they_do_for_x_programs() {
        let wild = entry(FAMILY_WILD, b"", "", COOKIE, b"any");
        for address in [None, Some("127.0.0.1"), Some("192.0.2.7")] {
            assert_eq!(found(&wild, 5, address).unwrap(), b"any");
        }
        let numberless = entry(FAMILY_LOCAL, b"desk", "", COOKIE, b"any display");
        assert_eq!(found(&numberless, 9, None).unwrap(), b"any display");
    }

    #[test]
    fn a_damaged_file_gives_the_entries_before_the_damage() {
        let good = entry(FAMILY_LOCAL, b"desk", "0", COOKIE, b"right");
        let next = entry(FAMILY_LOCAL, b"desk", "1", COOKIE, b"cut off");
        let file = [good.clone(), next].concat();
        for length in 0..file.len() {
            let cut = &file[..length];
            assert_eq!(found(cut, 0, None).is_some(), length >= good.len());
            assert_eq!(found(cut, 1, None), None);
        }
    }

    #[tokio::test]
    async fn a_missing_file_has_no_cookie() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Xauthority");
        assert!(cookie(&path, 0, None).await.is_none());
        std::fs::write(&path, entry(FAMILY_WILD, b"", "0", COOKIE, b"right")).unwrap();
        assert_eq!(cookie(&path, 0, None).await.unwrap().to_vec(), b"right");
    }
}
