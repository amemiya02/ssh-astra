use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap};
use std::fmt::Write as _;
use std::net::IpAddr;
use std::sync::LazyLock;

use regex::Regex;

/// Matches standalone IPv4 literals (so colon-joined port-forward specs like
/// `127.0.0.1:8080:192.168.1.50:5432` or `proxy:10.0.0.1:1080` are never
/// swallowed by a greedy IPv6 pattern and leaked unredacted).
static IPV4_CANDIDATES: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:[0-9]{1,3}\.){3}[0-9]{1,3}").expect("IPv4 regex is valid"));

/// Matches IPv6 literals (with optional IPv4 tail and `%zone`), anchored away
/// from a leading colon followed by a non-colon so `addr:2001:db8::1` starts
/// at `2001:db8::1` rather than `:2001:db8::1`.
static IPV6_CANDIDATES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:(?:::[0-9a-f:.]*)|(?:[0-9a-f]{1,4}:[0-9a-f:.]*:[0-9a-f:.]*))(?:%[\w.~\-]+)?",
    )
    .expect("IPv6 regex is valid")
});

struct Match<'a> {
    start: usize,
    end: usize,
    original: &'a str,
}

/// Replaces complete configured values and IP literals with codes allocated in
/// order of first appearance. Raw and JSON-escaped forms share a code.
///
/// Uses a first-byte length-bucketed scanner instead of a single giant `|`
/// alternation `Regex` so large Host vaults (500+ Hosts) never stall compiling
/// a multi-megabyte NFA or fail with `regex::Error::CompiledTooBig`.
pub(super) fn redact<'a>(
    log: &str,
    sensitive: impl IntoIterator<Item = &'a str>,
) -> Result<String, regex::Error> {
    let mut literals: BTreeMap<String, &'a str> = BTreeMap::new();
    for value in sensitive.into_iter().filter(|value| !value.is_empty()) {
        let escaped = serde_json::to_string(value).expect("a string serializes to JSON");
        literals.insert(escaped[1..escaped.len() - 1].to_owned(), value);
        literals.insert(value.to_owned(), value);
    }

    let mut matches = Vec::new();
    if !literals.is_empty() {
        // Bucket patterns by first byte, longest first within each bucket.
        let mut buckets: [Vec<(&[u8], &'a str)>; 256] = std::array::from_fn(|_| Vec::new());
        for (needle, &original) in &literals {
            let bytes = needle.as_bytes();
            if let Some(&first) = bytes.first() {
                buckets[first as usize].push((bytes, original));
            }
        }
        for bucket in &mut buckets {
            bucket.sort_unstable_by_key(|(b, _)| Reverse(b.len()));
        }

        let hay = log.as_bytes();
        let mut i = 0;
        while i < hay.len() {
            let bucket = &buckets[hay[i] as usize];
            if !bucket.is_empty() {
                let tail = &hay[i..];
                let mut matched_len = 0usize;
                for &(needle, original) in bucket {
                    if needle.len() <= tail.len() && tail.starts_with(needle) {
                        let end = i + needle.len();
                        if complete_token(log, i, end) {
                            matches.push(Match {
                                start: i,
                                end,
                                original,
                            });
                            matched_len = needle.len();
                            break;
                        }
                    }
                }
                if matched_len > 0 {
                    i += matched_len;
                    continue;
                }
            }
            i += 1;
        }
    }

    // Scan IPv6 first (handles IPv4-mapped IPv6 like `::ffff:192.0.2.9` as one match).
    let mut v6_spans: Vec<(usize, usize)> = Vec::new();
    if log.contains(':') {
        for found in IPV6_CANDIDATES.find_iter(log) {
            let raw = found.as_str();
            let text = raw.trim_end_matches('.');
            let start = found.start();
            let end = start + text.len();
            let address = text.split_once('%').map_or(text, |(address, _)| address);
            if address.parse::<IpAddr>().is_ok()
                && !log[..start].chars().next_back().is_some_and(word_char)
                && !log[end..].chars().next().is_some_and(word_char)
            {
                v6_spans.push((start, end));
                matches.push(Match {
                    start,
                    end,
                    original: text,
                });
            }
        }
    }

    // Scan IPv4 independently so colon-delimited `host:ip:port` specs always get redacted.
    if log.contains('.') {
        let mut v6_idx = 0;
        for found in IPV4_CANDIDATES.find_iter(log) {
            let start = found.start();
            let end = found.end();
            while v6_idx < v6_spans.len() && v6_spans[v6_idx].1 <= start {
                v6_idx += 1;
            }
            if v6_idx < v6_spans.len() && start < v6_spans[v6_idx].1 && end > v6_spans[v6_idx].0 {
                continue;
            }
            let text = found.as_str();
            if text.parse::<IpAddr>().is_ok()
                && !log[..start]
                    .chars()
                    .next_back()
                    .is_some_and(|c| word_char(c) || c == '.')
                && !log[end..].chars().next().is_some_and(|c| {
                    word_char(c)
                        || c == '.' && log[end + 1..].starts_with(|ch: char| ch.is_ascii_digit())
                })
            {
                matches.push(Match {
                    start,
                    end,
                    original: text,
                });
            }
        }
    }

    matches.sort_by_key(|found| (found.start, Reverse(found.end)));
    let mut codes = HashMap::new();
    let mut result = String::with_capacity(log.len());
    let mut offset = 0;
    for found in matches {
        if found.start < offset {
            offset = offset.max(found.end);
            continue;
        }
        result.push_str(&log[offset..found.start]);
        let next = codes.len() + 1;
        let code = codes.entry(found.original).or_insert(next);
        let _ = write!(result, "⟦{code}⟧");
        offset = found.end;
    }
    result.push_str(&log[offset..]);
    Ok(result)
}

fn complete_token(log: &str, start: usize, end: usize) -> bool {
    let first = log[start..end].chars().next().is_some_and(word_char);
    let last = log[start..end].chars().next_back().is_some_and(word_char);
    !(first && log[..start].chars().next_back().is_some_and(word_char)
        || last && log[end..].chars().next().is_some_and(word_char))
}

fn word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

#[cfg(test)]
mod tests {
    use super::redact;

    #[test]
    fn a_diagnostic_report_redacts_configured_values_and_ips_consistently() {
        let identities = [
            "Production edge",
            "edge.example.net",
            "sam",
            "Private relay",
            "relay-uuid",
            "api.internal",
            "/Users/sam/.ssh/id prod",
            "/Users/sam",
            "192.0.2.42",
        ];
        let log = "Production edge sam@edge.example.net via Private relay relay-uuid\n\
                   key=/Users/sam/.ssh/id prod home=/Users/sam forward=api.internal:5432\n\
                   repeat=sam, edge.example.net 192.0.2.42:22 then 192.0.2.42.\n\
                   ip=[2001:db8::1]:22 then 2001:db8::1 and ::ffff:192.0.2.9\n\
                   unrelated: sample time=12:30:00 version=1.2.3 src=sshastra_core::files::transfer";

        let output = redact(log, identities).unwrap();
        assert_eq!(
            output,
            "⟦1⟧ ⟦2⟧@⟦3⟧ via ⟦4⟧ ⟦5⟧\n\
                            key=⟦6⟧ home=⟦7⟧ forward=⟦8⟧:5432\n\
                            repeat=⟦2⟧, ⟦3⟧ ⟦9⟧:22 then ⟦9⟧.\n\
                            ip=[⟦10⟧]:22 then ⟦10⟧ and ⟦11⟧\n\
                            unrelated: sample time=12:30:00 version=1.2.3 src=sshastra_core::files::transfer"
        );
    }

    #[test]
    fn redacts_colon_joined_port_forwards_and_prefixed_ips() {
        let log = "proxy:10.0.0.1:1080 fwd=127.0.0.1:8080:192.168.1.50:5432 addr:2001:db8::1";
        let output = redact(log, std::iter::empty()).unwrap();
        assert!(!output.contains("10.0.0.1"), "leaked 10.0.0.1: {output}");
        assert!(
            !output.contains("192.168.1.50"),
            "leaked 192.168.1.50: {output}"
        );
        assert!(
            !output.contains("2001:db8::1"),
            "leaked 2001:db8::1: {output}"
        );
        assert_eq!(output, "proxy:⟦1⟧:1080 fwd=⟦2⟧:8080:⟦3⟧:5432 addr:⟦4⟧");
    }
}
