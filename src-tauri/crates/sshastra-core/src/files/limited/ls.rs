//! Reading what the Limited file access scripts print: the names a shell
//! glob found (exact bytes) and `ls -lnq` lines for their metadata.

use std::collections::HashMap;

use chrono::{Datelike, NaiveDate};

use super::super::{FileEntry, FileKind, FileStat};

/// How `ls` printed times: `--time-style=+%s` (GNU) gives seconds; anything
/// else prints `Mmm dd HH:MM` or `Mmm dd  YYYY` in UTC.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Dialect {
    Seconds,
    Posix,
}

impl Dialect {
    /// The marker line the scripts print before running `ls`.
    pub(super) fn from_marker(marker: &[u8]) -> Option<Self> {
        match marker {
            b"G" => Some(Self::Seconds),
            b"P" => Some(Self::Posix),
            _ => None,
        }
    }
}

/// One `ls -lnq` line, up to the name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct LsLine<'a> {
    pub kind: FileKind,
    pub permissions: u32,
    pub uid: Option<u32>,
    pub gid: Option<u32>,
    /// 0 for devices, which show their numbers instead.
    pub size: u64,
    pub modified: Option<u64>,
    /// The name as `ls -q` shows it, then ` -> target` for a symlink.
    pub rest: &'a [u8],
}

impl LsLine<'_> {
    pub(super) fn stat(&self) -> FileStat {
        FileStat {
            kind: self.kind,
            size: self.size,
            modified: self.modified,
            permissions: Some(self.permissions),
        }
    }
}

/// Reads one `ls -lnq` line; `None` for anything else (the `total` line).
/// `now` (seconds since the epoch) gives the year a [`Dialect::Posix`]
/// `HH:MM` time leaves out.
pub(super) fn parse_line(line: &[u8], dialect: Dialect, now: i64) -> Option<LsLine<'_>> {
    let mut fields = Fields { line, at: 0 };
    let mode = fields.next()?;
    if mode.len() < 10 {
        return None;
    }
    let kind = match mode[0] {
        b'-' => FileKind::File,
        b'd' => FileKind::Dir,
        b'l' => FileKind::Symlink,
        b'c' | b'b' | b'p' | b's' | b'D' => FileKind::Other,
        _ => return None,
    };
    let permissions = permissions(&mode[1..10])?;
    number::<u64>(fields.next()?)?; // links
    let uid = number(fields.next()?);
    let gid = number(fields.next()?);
    let size_field = fields.next()?;
    let size = if size_field.ends_with(b",") {
        fields.next()?; // the minor device number
        0
    } else {
        number(size_field)?
    };
    let modified = match dialect {
        Dialect::Seconds => {
            let field = fields.next()?;
            std::str::from_utf8(field)
                .ok()?
                .parse::<i64>()
                .ok()
                .and_then(|time| u64::try_from(time).ok())
        }
        Dialect::Posix => {
            let (month, day, time) = (fields.next()?, fields.next()?, fields.next()?);
            posix_time(month, day, time, now)
        }
    };
    // Exactly one space separates the time from the name, which may itself
    // start with spaces.
    let rest = line.get(fields.at + 1..).filter(|rest| !rest.is_empty())?;
    Some(LsLine {
        kind,
        permissions,
        uid,
        gid,
        size,
        modified,
        rest,
    })
}

struct Fields<'a> {
    line: &'a [u8],
    at: usize,
}

impl<'a> Fields<'a> {
    fn next(&mut self) -> Option<&'a [u8]> {
        while self.line.get(self.at) == Some(&b' ') {
            self.at += 1;
        }
        let start = self.at;
        while self.line.get(self.at).is_some_and(|&b| b != b' ') {
            self.at += 1;
        }
        (self.at > start).then(|| &self.line[start..self.at])
    }
}

fn number<T: std::str::FromStr>(field: &[u8]) -> Option<T> {
    std::str::from_utf8(field).ok()?.parse().ok()
}

/// `rwxr-sr-t` as bits, with setuid, setgid and sticky.
fn permissions(text: &[u8]) -> Option<u32> {
    let mut mode = 0;
    for (index, &c) in text.iter().enumerate() {
        let bit = 0o400 >> index;
        let special = match index {
            2 => 0o4000,
            5 => 0o2000,
            8 => 0o1000,
            _ => 0,
        };
        match (index % 3, c) {
            (_, b'-') => {}
            (0, b'r') | (1, b'w') | (2, b'x') => mode |= bit,
            (2, b's' | b't') if special != 0 => mode |= bit | special,
            (2, b'S' | b'T') if special != 0 => mode |= special,
            _ => return None,
        }
    }
    Some(mode)
}

fn posix_time(month: &[u8], day: &[u8], time: &[u8], now: i64) -> Option<u64> {
    const MONTHS: [&[u8]; 12] = [
        b"Jan", b"Feb", b"Mar", b"Apr", b"May", b"Jun", b"Jul", b"Aug", b"Sep", b"Oct", b"Nov",
        b"Dec",
    ];
    let month = MONTHS.iter().position(|&m| m == month)? as u32 + 1;
    let day: u32 = number(day)?;
    let at = |year: i32, hour: u32, minute: u32| {
        NaiveDate::from_ymd_opt(year, month, day)?
            .and_hms_opt(hour, minute, 0)
            .map(|time| time.and_utc().timestamp())
    };
    let seconds = match time.iter().position(|&b| b == b':') {
        Some(colon) => {
            let (hour, minute) = (number(&time[..colon])?, number(&time[colon + 1..])?);
            let year = chrono::DateTime::from_timestamp(now, 0)?.year();
            // `ls` prints a time without its year only for the past months.
            match at(year, hour, minute)? {
                time if time > now + 86_400 => at(year - 1, hour, minute)?,
                time => time,
            }
        }
        None => at(number(time)?, 0, 0)?,
    };
    u64::try_from(seconds).ok()
}

/// A name as `ls -q` shows it in the C locale: each byte that is not
/// printable ASCII becomes `?`.
pub(super) fn masked(name: &[u8]) -> Vec<u8> {
    name.iter()
        .map(|&b| if (0x20..0x7f).contains(&b) { b } else { b'?' })
        .collect()
}

/// One name the shell glob found: its kind as `test` saw it without
/// following links, and for a symlink the kind of its target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Found {
    pub name: Vec<u8>,
    pub kind: FileKind,
    pub link_target: Option<FileKind>,
}

/// Reads the names section: `<kind><target><name>\0` records ending with an
/// empty one. Returns the names and what follows the section.
pub(super) fn parse_names(output: &[u8]) -> Option<(Vec<Found>, &[u8])> {
    let mut found = Vec::new();
    let mut rest = output;
    loop {
        let end = rest.iter().position(|&b| b == 0)?;
        let (record, after) = (&rest[..end], &rest[end + 1..]);
        rest = after;
        let [kind, target, name @ ..] = record else {
            return record.is_empty().then_some((found, rest));
        };
        let kind_of = |c: u8| match c {
            b'd' => Some(FileKind::Dir),
            b'f' => Some(FileKind::File),
            b'l' => Some(FileKind::Symlink),
            b'o' => Some(FileKind::Other),
            _ => None,
        };
        let kind = kind_of(*kind)?;
        if name.is_empty() || name.contains(&b'/') {
            return None;
        }
        found.push(Found {
            name: name.to_vec(),
            kind,
            link_target: if kind == FileKind::Symlink {
                kind_of(*target)
            } else {
                None
            },
        });
    }
}

/// The entries of a listing: every name found, with the metadata of the
/// `ls` line that shows it. A name no line can be told apart for keeps its
/// kind with its size unknown.
pub(super) fn entries(found: Vec<Found>, ls: &[u8], dialect: Dialect, now: i64) -> Vec<FileEntry> {
    let mut by_mask: HashMap<Vec<u8>, Vec<usize>> = HashMap::new();
    for (index, item) in found.iter().enumerate() {
        by_mask.entry(masked(&item.name)).or_default().push(index);
    }
    let mut lines: Vec<Option<LsLine<'_>>> = vec![None; found.len()];
    for line in ls.split(|&b| b == b'\n') {
        let Some(parsed) = parse_line(line, dialect, now) else {
            continue;
        };
        let rest = parsed.rest;
        let mut keys = vec![rest];
        if parsed.kind == FileKind::Symlink {
            // `name -> target`: the name may itself hold ` -> `.
            let arrows: Vec<_> = rest
                .windows(4)
                .enumerate()
                .filter(|(_, w)| *w == b" -> ")
                .map(|(at, _)| at)
                .collect();
            keys.extend(arrows.iter().rev().map(|&at| &rest[..at]));
        }
        let slot = keys.iter().find_map(|key| {
            by_mask
                .get(*key)?
                .iter()
                .copied()
                .find(|&index| lines[index].is_none() && found[index].kind == parsed.kind)
        });
        if let Some(index) = slot {
            lines[index] = Some(parsed);
        }
    }
    found
        .into_iter()
        .zip(lines)
        .map(|(item, line)| FileEntry {
            name: String::from_utf8_lossy(&item.name).into_owned(),
            kind: item.kind,
            size: line.as_ref().map_or(0, |line| line.size),
            size_unknown: line.is_none(),
            modified: line.as_ref().and_then(|line| line.modified),
            permissions: line.as_ref().map(|line| line.permissions),
            uid: line.as_ref().and_then(|line| line.uid),
            gid: line.as_ref().and_then(|line| line.gid),
            link_target: item.link_target,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2024-06-01T00:00:00Z.
    const NOW: i64 = 1_717_200_000;

    #[test]
    fn reads_a_gnu_line_with_seconds() {
        let line = parse_line(
            b"-rw-r----- 1 0 0 6 1704164645 hello.txt",
            Dialect::Seconds,
            NOW,
        )
        .unwrap();
        assert_eq!(line.kind, FileKind::File);
        assert_eq!(line.permissions, 0o640);
        assert_eq!((line.uid, line.gid), (Some(0), Some(0)));
        assert_eq!(line.size, 6);
        assert_eq!(line.modified, Some(1_704_164_645));
        assert_eq!(line.rest, b"hello.txt");
    }

    #[test]
    fn reads_a_posix_line_in_utc_and_finds_the_missing_year() {
        let old = parse_line(
            b"drwxr-xr-x    2 1000     1000          4096 Jan  2  2024 docs",
            Dialect::Posix,
            NOW,
        )
        .unwrap();
        assert_eq!(old.kind, FileKind::Dir);
        assert_eq!(old.modified, Some(1_704_153_600));

        // Within the past months: this year.
        let recent = parse_line(b"-rw-r--r-- 1 0 0 1 May 31 23:59 x", Dialect::Posix, NOW).unwrap();
        assert_eq!(recent.modified, Some(NOW as u64 - 60));
        // A month later than now in the year means last year.
        let december =
            parse_line(b"-rw-r--r-- 1 0 0 1 Dec 31 12:00 x", Dialect::Posix, NOW).unwrap();
        assert_eq!(december.modified, Some(1_704_024_000));
    }

    #[test]
    fn keeps_spaces_that_start_a_name_and_reads_special_bits() {
        let line = parse_line(
            b"drwxrwxrwt 2 0 0 4096 1704164645   two spaces",
            Dialect::Seconds,
            NOW,
        )
        .unwrap();
        assert_eq!(line.permissions, 0o1777);
        assert_eq!(line.rest, b"  two spaces");
        for (mode, bits) in [
            (&b"rwsr-Sr-T"[..], 0o7744),
            (b"r-xr-sr-x", 0o2555),
            (b"---------", 0),
        ] {
            assert_eq!(permissions(mode), Some(bits), "{mode:?}");
        }
    }

    #[test]
    fn reads_devices_links_and_acl_markers() {
        let device = parse_line(
            b"crw-rw-rw-  1 0 0 1,   3 1704164645 null",
            Dialect::Seconds,
            NOW,
        )
        .unwrap();
        assert_eq!((device.kind, device.size), (FileKind::Other, 0));
        assert_eq!(device.rest, b"null");

        let link = parse_line(
            b"lrwxrwxrwx+ 1 0 0 4 1704164645 docs-link -> docs",
            Dialect::Seconds,
            NOW,
        )
        .unwrap();
        assert_eq!(link.kind, FileKind::Symlink);
        assert_eq!(link.rest, b"docs-link -> docs");
    }

    #[test]
    fn ignores_what_is_not_an_entry() {
        for line in [&b"total 12"[..], b"", b"ls: cannot open"] {
            assert_eq!(parse_line(line, Dialect::Seconds, NOW), None, "{line:?}");
        }
    }

    #[test]
    fn masks_bytes_ls_would_not_print() {
        assert_eq!(masked(b"a b'\"c"), b"a b'\"c");
        assert_eq!(masked(b"line\nbreak\t\x7f"), b"line?break??");
        assert_eq!(masked("é".as_bytes()), b"??");
    }

    #[test]
    fn names_are_read_up_to_the_empty_record() {
        let (found, rest) =
            parse_names(b"f-a b\0d-line\nbreak\0lddocs-link\0lxdangling\0\0G\nls").unwrap();
        assert_eq!(rest, b"G\nls");
        assert_eq!(
            found,
            [
                Found {
                    name: b"a b".to_vec(),
                    kind: FileKind::File,
                    link_target: None
                },
                Found {
                    name: b"line\nbreak".to_vec(),
                    kind: FileKind::Dir,
                    link_target: None
                },
                Found {
                    name: b"docs-link".to_vec(),
                    kind: FileKind::Symlink,
                    link_target: Some(FileKind::Dir)
                },
                Found {
                    name: b"dangling".to_vec(),
                    kind: FileKind::Symlink,
                    link_target: None
                },
            ]
        );
        assert_eq!(parse_names(b"f-unterminated"), None);
        assert_eq!(parse_names(b"f-a/b\0\0"), None);
    }

    #[test]
    fn every_found_name_gets_the_line_that_shows_it() {
        let (found, _) =
            parse_names(b"f-line\nbreak\0f-line\tbreak\0d-  lead\0llx -> y\0llx\0f-unseen\0\0")
                .unwrap();
        let ls = b"total 8\n\
            drwxr-xr-x 2 0 0 4096 10 .\n\
            -rw-r--r-- 1 0 0 1 11 line?break\n\
            -rw-r--r-- 1 0 0 2 12 line?break\n\
            drwxr-xr-x 2 0 0 4096 13   lead\n\
            lrwxrwxrwx 1 0 0 1 14 x -> y -> z\n\
            lrwxrwxrwx 1 0 0 1 15 x -> w\n";
        let entries = entries(found, ls, Dialect::Seconds, NOW);
        let summary: Vec<_> = entries
            .iter()
            .map(|e| (e.name.as_str(), e.modified, e.size_unknown))
            .collect();
        assert_eq!(
            summary,
            [
                ("line\nbreak", Some(11), false),
                ("line\tbreak", Some(12), false),
                ("  lead", Some(13), false),
                ("x -> y", Some(14), false),
                ("x", Some(15), false),
                ("unseen", None, true),
            ]
        );
    }
}
