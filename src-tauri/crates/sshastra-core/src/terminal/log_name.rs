use chrono::{DateTime, FixedOffset};

/// The file name template a Terminal log uses unless the user sets one.
pub const DEFAULT_LOG_NAME_TEMPLATE: &str = "{host}-{date}-{time}";

/// The names a log file name template writes in braces, as the tab title
/// template does (`features/workspace/title-template.ts`).
pub const LOG_NAME_VARIABLES: [&str; 5] = ["host", "address", "date", "time", "seq"];

/// What a log file name template can show.
#[derive(Debug, Clone)]
pub struct LogNameContext<'a> {
    /// The Host's name, or `Local`.
    pub host: &'a str,
    /// The Host's address; a Local terminal has none.
    pub address: Option<&'a str>,
    /// When the log starts, in the local time zone it is named in.
    pub time: DateTime<FixedOffset>,
    /// 1 for the first try, counting up while the name is taken.
    pub seq: u32,
}

/// Longest name before the sequence number, in bytes: well below the 255 a
/// file name may have, leaving room for `-N` and `.log`.
const MAX_NAME_BYTES: usize = 160;

/// The file name (without `.log`) for a log, from a template such as
/// `{host}-{date}-{time}`: `{date}` is `2026-11-29`, `{time}` `090507`, both
/// in the time's own offset. A separator next to a missing value is left out
/// as in tab title templates; unknown `{names}` are plain text. A template
/// without `{seq}` gets `-N` appended once the plain name is taken (`seq` 2
/// and up). Characters no file name may hold become `-`; leading and trailing
/// dots, dashes and spaces are dropped (no hidden or option-like files), a
/// name Windows reserves gets a leading `_`, and an empty one is `Terminal`.
/// The real Host name and address are written, privacy mode or not.
pub fn log_file_name(template: &str, context: &LogNameContext<'_>) -> String {
    let date = context.time.format("%Y-%m-%d").to_string();
    let time = context.time.format("%H%M%S").to_string();
    let seq = context.seq.to_string();
    let value = |name: &str| -> Option<&str> {
        let value = match name {
            "host" => context.host,
            "address" => context.address?,
            "date" => &date,
            "time" => &time,
            "seq" => &seq,
            _ => return None,
        };
        let value = value.trim();
        (!value.is_empty()).then_some(value)
    };

    let parts = split_template(template);
    let mut name = String::new();
    if parts.len() == 1 {
        name.push_str(parts[0]);
    } else {
        let mut shown = String::new();
        let mut any = false;
        for index in (1..parts.len()).step_by(2) {
            let Some(value) = value(parts[index]) else {
                continue;
            };
            if any {
                shown.push_str(parts[index - 1]);
            }
            shown.push_str(value);
            any = true;
        }
        if any {
            name = format!("{}{shown}{}", parts[0], parts[parts.len() - 1]);
        }
    }

    let mut name = clean(&name);
    if name.len() > MAX_NAME_BYTES {
        let mut end = MAX_NAME_BYTES;
        while !name.is_char_boundary(end) {
            end -= 1;
        }
        name.truncate(end);
        name = trim(&name).to_owned();
    }
    if name.is_empty() {
        name.push_str("Terminal");
    }
    if is_reserved_on_windows(&name) {
        name.insert(0, '_');
    }
    let has_seq = parts.iter().skip(1).step_by(2).any(|part| *part == "seq");
    if !has_seq && context.seq > 1 {
        name.push_str(&format!("-{}", context.seq));
    }
    name
}

/// Text and variable names, alternating: text, name, text, ..., text.
fn split_template(template: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut text_start = 0;
    let mut search = 0;
    while let Some(open) = template[search..].find('{').map(|at| search + at) {
        let rest = &template[open + 1..];
        let Some(close) = rest.find('}') else {
            break;
        };
        let name = &rest[..close];
        if LOG_NAME_VARIABLES.contains(&name) {
            parts.push(&template[text_start..open]);
            parts.push(name);
            text_start = open + close + 2;
            search = text_start;
        } else {
            search = open + 1;
        }
    }
    parts.push(&template[text_start..]);
    parts
}

fn clean(name: &str) -> String {
    let name: String = name
        .chars()
        .map(|ch| {
            if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
            {
                '-'
            } else {
                ch
            }
        })
        .collect();
    trim(&name).to_owned()
}

fn trim(name: &str) -> &str {
    name.trim_matches(|ch: char| ch.is_whitespace() || ch == '.' || ch == '-')
}

fn is_reserved_on_windows(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).trim_end();
    let upper = stem.to_ascii_uppercase();
    matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((upper.starts_with("COM") || upper.starts_with("LPT"))
            && upper.len() == 4
            && upper.as_bytes()[3].is_ascii_digit())
}
