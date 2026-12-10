//! KnownHosts: server identities the user has accepted, kept in OpenSSH's own
//! `known_hosts` format so sshastra and the `ssh` command line trust the same
//! hosts.
//!
//! Reading follows OpenSSH: hashed host names (`|1|salt|hash`), `[host]:port`
//! for non-22 ports, comma-separated patterns with `*`/`?` and `!` negation,
//! `@revoked` lines. `@cert-authority` lines are not host keys and are ignored.
//! Accepting a host appends a plain (unhashed) line to the user's file.

use crate::util::MutexExt;
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use hmac::{Hmac, KeyInit, Mac};
use russh::keys::{HashAlg, PublicKey};
use serde::Serialize;
use sha1::Sha1;

use crate::ssh::shell_quote;

/// A server's public host key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostKey(PublicKey);

impl HostKey {
    /// Parses `"<algorithm> <base64> [comment]"`, as in a `.pub` file.
    pub fn from_openssh(line: &str) -> Result<Self, KnownHostsError> {
        PublicKey::from_openssh(line.trim())
            .map(Self)
            .map_err(|e| KnownHostsError::InvalidKey(e.to_string()))
    }

    /// `SHA256:…`, the form `ssh` and `ssh-keygen -l` print.
    pub fn fingerprint(&self) -> String {
        self.0.fingerprint(HashAlg::Sha256).to_string()
    }

    /// For example `ssh-ed25519`.
    pub fn algorithm(&self) -> String {
        self.0.algorithm().as_str().to_owned()
    }

    /// `"<algorithm> <base64>"`, without a comment.
    pub fn to_openssh(&self) -> String {
        let full = self.0.to_openssh().unwrap_or_default();
        full.split_whitespace()
            .take(2)
            .collect::<Vec<_>>()
            .join(" ")
    }

    pub(crate) fn same_key(&self, other: &HostKey) -> bool {
        self.0.key_data() == other.0.key_data()
    }
}

impl From<PublicKey> for HostKey {
    fn from(key: PublicKey) -> Self {
        Self(key)
    }
}

/// The outcome of checking a server's key against the known hosts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    /// A recorded key for this host equals the server's key.
    Match,
    /// No key of this type is recorded for this host: ask the user.
    Unknown,
    /// A different key of the same type is recorded: possibly an attack.
    /// The connection must be refused.
    Mismatch(KnownHost),
    /// The key is listed as `@revoked`. The connection must be refused.
    Revoked,
}

/// Where the previously recorded key lives, so the user can fix it by hand.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KnownHost {
    pub fingerprint: String,
    pub path: PathBuf,
    /// 1-based line number in `path`.
    pub line: usize,
}

/// A view of a user file entry. The hostname field keeps the original
/// patterns and hashed names intact.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownHostEntry {
    pub line: usize,
    pub hosts: String,
    pub marker: Option<&'static str>,
    pub algorithm: String,
    pub fingerprint: String,
    pub removal_command: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum KnownHostsError {
    #[error("could not access {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("invalid public key: {0}")]
    InvalidKey(String),
}

/// Cached index of one `known_hosts` file, invalidated when file metadata changes.
#[derive(Debug)]
struct CachedFile {
    stamp: FileStamp,
    /// Exact lowercase host patterns -> line indices into `lines`.
    exact: HashMap<String, Vec<usize>>,
    /// Lines containing wildcards (`*`/`?`), negations (`!`), or hashed (`|1|`) patterns.
    dynamic: Vec<usize>,
    lines: Vec<RawLine>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime_sec: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
}

#[derive(Debug, Clone)]
struct RawLine {
    line_no: usize,
    marker: Marker,
    patterns: String,
    algorithm: String,
    blob: String,
    key: Option<HostKey>,
}

fn file_stamp(meta: &fs::Metadata) -> FileStamp {
    FileStamp {
        len: meta.len(),
        modified: meta.modified().ok(),
        #[cfg(unix)]
        ino: std::os::unix::fs::MetadataExt::ino(meta),
        #[cfg(unix)]
        ctime_sec: std::os::unix::fs::MetadataExt::ctime(meta),
        #[cfg(unix)]
        ctime_nsec: std::os::unix::fs::MetadataExt::ctime_nsec(meta),
    }
}

/// The user's `known_hosts` file (read and appended to), plus any system-wide
/// files (read only).
#[derive(Debug, Clone)]
pub struct KnownHosts {
    user_file: PathBuf,
    global_files: Vec<PathBuf>,
    cache: Arc<Mutex<HashMap<PathBuf, CachedFile>>>,
}

impl KnownHosts {
    pub fn new(user_file: impl Into<PathBuf>) -> Self {
        Self {
            user_file: user_file.into(),
            global_files: Vec::new(),
            cache: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// The files `ssh` uses by default: `~/.ssh/known_hosts`, and
    /// `/etc/ssh/ssh_known_hosts` on Unix. `None` when there is no home dir.
    pub fn system_default() -> Option<Self> {
        let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })?;
        let kh = Self::new(PathBuf::from(home).join(".ssh").join("known_hosts"));
        Some(if cfg!(unix) {
            kh.with_global_file("/etc/ssh/ssh_known_hosts")
        } else {
            kh
        })
    }

    /// Also trust keys from `path`, without ever writing to it.
    pub fn with_global_file(mut self, path: impl Into<PathBuf>) -> Self {
        self.global_files.push(path.into());
        self
    }

    pub fn user_file(&self) -> &Path {
        &self.user_file
    }

    /// Lists the configured user file in file order. A missing file returns `None`.
    pub fn list_user_entries(&self) -> Result<Option<Vec<KnownHostEntry>>, KnownHostsError> {
        let Some(contents) = read_optional(&self.user_file)? else {
            return Ok(None);
        };
        Ok(Some(
            contents
                .lines()
                .enumerate()
                .filter_map(|(index, line)| {
                    let entry = Entry::parse(line)?;
                    let marker = match entry.marker {
                        Marker::None => None,
                        Marker::CertAuthority => Some("@cert-authority"),
                        Marker::Revoked => Some("@revoked"),
                    };
                    Some(KnownHostEntry {
                        line: index + 1,
                        hosts: entry.patterns.to_owned(),
                        marker,
                        algorithm: entry.key.algorithm(),
                        fingerprint: entry.key.fingerprint(),
                        removal_command: removal_command(&entry, &self.user_file, cfg!(windows)),
                    })
                })
                .collect(),
        ))
    }

    pub fn verify(&self, host: &str, port: u16, key: &HostKey) -> Result<Verdict, KnownHostsError> {
        let name = lookup_name(host, port);
        let lower_name = name.to_ascii_lowercase();
        let mut mismatch = None;
        let mut matched = false;

        let mut cache = self.cache.lock_or_recover();
        for path in std::iter::once(&self.user_file).chain(&self.global_files) {
            let meta = match fs::metadata(path) {
                Ok(meta) => meta,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    cache.remove(path);
                    continue;
                }
                Err(source) => {
                    return Err(KnownHostsError::Io {
                        path: path.clone(),
                        source,
                    })
                }
            };
            let stamp = file_stamp(&meta);
            let needs_reload = cache.get(path).is_none_or(|c| c.stamp != stamp);
            if needs_reload {
                let Some(contents) = read_optional(path)? else {
                    cache.remove(path);
                    continue;
                };
                cache.insert(path.clone(), build_cached_file(&contents, stamp));
            }
            let cached = cache.get_mut(path).expect("inserted above");

            // Gather candidate line indices in file order: exact literal hits + dynamic (wildcard/hashed) lines.
            let exact_slice = cached
                .exact
                .get(&lower_name)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let dyn_slice = cached.dynamic.as_slice();
            let (mut ei, mut di) = (0, 0);
            while ei < exact_slice.len() || di < dyn_slice.len() {
                let idx = match (exact_slice.get(ei), dyn_slice.get(di)) {
                    (Some(&a), Some(&b)) if a < b => {
                        ei += 1;
                        a
                    }
                    (Some(&a), Some(&b)) if a == b => {
                        ei += 1;
                        di += 1;
                        a
                    }
                    (Some(_), Some(&b)) => {
                        di += 1;
                        b
                    }
                    (Some(&a), None) => {
                        ei += 1;
                        a
                    }
                    (None, Some(&b)) => {
                        di += 1;
                        b
                    }
                    (None, None) => break,
                };
                let raw = &mut cached.lines[idx];
                if !patterns_match(&raw.patterns, &name) {
                    continue;
                }
                if raw.key.is_none() {
                    let Ok(parsed) =
                        HostKey::from_openssh(&format!("{} {}", raw.algorithm, raw.blob))
                    else {
                        continue;
                    };
                    raw.key = Some(parsed);
                }
                let parsed = raw.key.as_ref().expect("populated above");
                match raw.marker {
                    Marker::CertAuthority => {}
                    Marker::Revoked if parsed.same_key(key) => return Ok(Verdict::Revoked),
                    Marker::Revoked => {}
                    Marker::None if parsed.same_key(key) => matched = true,
                    Marker::None if parsed.algorithm() == key.algorithm() => {
                        mismatch.get_or_insert_with(|| KnownHost {
                            fingerprint: parsed.fingerprint(),
                            path: path.clone(),
                            line: raw.line_no,
                        });
                    }
                    Marker::None => {}
                }
            }
        }

        Ok(if matched {
            Verdict::Match
        } else if let Some(known) = mismatch {
            Verdict::Mismatch(known)
        } else {
            Verdict::Unknown
        })
    }

    /// Records `key` for `host:port` in the user's file, creating it (and
    /// `~/.ssh`) if needed.
    pub fn accept(&self, host: &str, port: u16, key: &HostKey) -> Result<(), KnownHostsError> {
        let path = &self.user_file;
        let io_err = |source| KnownHostsError::Io {
            path: path.clone(),
            source,
        };
        if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
            if !dir.exists() {
                create_private_dir(dir).map_err(io_err)?;
            }
        }

        let needs_newline = match read_optional(path)? {
            Some(existing) => !existing.is_empty() && !existing.ends_with('\n'),
            None => false,
        };
        let mut options = OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(path).map_err(io_err)?;

        let mut line = String::new();
        if needs_newline {
            line.push('\n');
        }
        line.push_str(&format!(
            "{} {}\n",
            lookup_name(host, port),
            key.to_openssh()
        ));
        file.write_all(line.as_bytes()).map_err(io_err)?;
        self.cache.lock_or_recover().remove(path);
        Ok(())
    }
}

/// The name OpenSSH looks up: `host` on port 22, else `[host]:port`.
fn lookup_name(host: &str, port: u16) -> String {
    if port == 22 {
        host.to_owned()
    } else {
        format!("[{host}]:{port}")
    }
}

/// `-R` matches a concrete endpoint and preserves CA and revocation lines.
/// A matching ordinary line is removed in full, including any other aliases.
fn removal_command(entry: &Entry<'_>, path: &Path, windows: bool) -> Option<String> {
    if entry.marker != Marker::None || !path.is_absolute() {
        return None;
    }
    let path = path.to_str()?;
    if !safe_clipboard_word(path, windows) {
        return None;
    }
    let patterns = || entry.patterns.split(',');
    // Hashed names are opaque. Negated patterns can exclude a literal alias
    // from matching its own line.
    if patterns().any(|pattern| pattern.starts_with(['!', '|'])) {
        return None;
    }
    let host = patterns().find(|pattern| {
        !pattern.is_empty()
            && !pattern.contains(['*', '?'])
            && safe_clipboard_word(pattern, windows)
    })?;
    let quote = if windows {
        powershell_quote
    } else {
        shell_quote
    };
    Some(format!("ssh-keygen -f {} -R {}", quote(path), quote(host)))
}

fn safe_clipboard_word(word: &str, windows: bool) -> bool {
    // Avoid control and bidi characters in pasted text. Embedded double
    // quotes also have different native argument handling in PowerShell versions.
    (!windows || !word.contains('"')) && !word.chars().any(|c| {
        c.is_control() || matches!(c, '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}' | '\u{fffd}')
    })
}

fn powershell_quote(word: &str) -> String {
    let mut quoted = String::from("'");
    for c in word.chars() {
        quoted.push(c);
        if matches!(c, '\'' | '\u{2018}'..='\u{201b}') {
            quoted.push(c);
        }
    }
    quoted.push('\'');
    quoted
}

fn read_optional(path: &Path) -> Result<Option<String>, KnownHostsError> {
    let mut file = match fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(source) => {
            return Err(KnownHostsError::Io {
                path: path.to_owned(),
                source,
            })
        }
    };
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .map_err(|source| KnownHostsError::Io {
            path: path.to_owned(),
            source,
        })?;
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

fn create_private_dir(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Marker {
    None,
    CertAuthority,
    Revoked,
}

fn tokenize_line(line: &str) -> Option<(Marker, &str, &str, &str)> {
    let mut fields = line.split_whitespace();
    let mut first = fields.next()?;
    if first.starts_with('#') {
        return None;
    }
    let marker = match first {
        "@cert-authority" => Marker::CertAuthority,
        "@revoked" => Marker::Revoked,
        m if m.starts_with('@') => return None,
        _ => Marker::None,
    };
    if marker != Marker::None {
        first = fields.next()?;
    }
    let algorithm = fields.next()?;
    let blob = fields.next()?;
    Some((marker, first, algorithm, blob))
}

fn build_cached_file(contents: &str, stamp: FileStamp) -> CachedFile {
    let mut exact: HashMap<String, Vec<usize>> = HashMap::new();
    let mut dynamic = Vec::new();
    let mut lines = Vec::new();
    for (index, line) in contents.lines().enumerate() {
        let Some((marker, patterns, algorithm, blob)) = tokenize_line(line) else {
            continue;
        };
        let id = lines.len();
        let mut is_dynamic = false;
        let mut literals = Vec::new();
        for pat in patterns.split(',') {
            if pat.starts_with("|1|") || pat.starts_with('!') || pat.contains(['*', '?']) {
                is_dynamic = true;
            } else if !pat.is_empty() {
                literals.push(pat.to_ascii_lowercase());
            }
        }
        if is_dynamic {
            dynamic.push(id);
        } else {
            for lit in literals {
                exact.entry(lit).or_default().push(id);
            }
        }
        lines.push(RawLine {
            line_no: index + 1,
            marker,
            patterns: patterns.to_owned(),
            algorithm: algorithm.to_owned(),
            blob: blob.to_owned(),
            key: None,
        });
    }
    CachedFile {
        stamp,
        exact,
        dynamic,
        lines,
    }
}

fn patterns_match(patterns: &str, name: &str) -> bool {
    let mut matched = false;
    for pattern in patterns.split(',') {
        if let Some(hashed) = pattern.strip_prefix("|1|") {
            matched |= hashed_matches(hashed, name);
        } else if let Some(negated) = pattern.strip_prefix('!') {
            if glob_matches(negated, name) {
                return false;
            }
        } else if pattern.eq_ignore_ascii_case(name) {
            matched = true;
        } else if pattern.contains(['*', '?']) || !pattern.is_ascii() || !name.is_ascii() {
            matched |= glob_matches(pattern, name);
        }
    }
    matched
}

struct Entry<'a> {
    marker: Marker,
    patterns: &'a str,
    key: HostKey,
}

impl<'a> Entry<'a> {
    /// `None` for blank lines, comments, unknown markers and malformed lines.
    fn parse(line: &'a str) -> Option<Self> {
        let mut fields = line.split_whitespace();
        let mut first = fields.next()?;
        if first.starts_with('#') {
            return None;
        }
        let marker = match first {
            "@cert-authority" => Marker::CertAuthority,
            "@revoked" => Marker::Revoked,
            m if m.starts_with('@') => return None,
            _ => Marker::None,
        };
        if marker != Marker::None {
            first = fields.next()?;
        }
        let algorithm = fields.next()?;
        let blob = fields.next()?;
        let key = HostKey::from_openssh(&format!("{algorithm} {blob}")).ok()?;
        Some(Self {
            marker,
            patterns: first,
            key,
        })
    }
}

/// `salt|hash` (both base64): HMAC-SHA1 keyed with the salt over the name.
fn hashed_matches(salt_and_hash: &str, name: &str) -> bool {
    let Some((salt, hash)) = salt_and_hash.split_once('|') else {
        return false;
    };
    let (Ok(salt), Ok(hash)) = (BASE64.decode(salt), BASE64.decode(hash)) else {
        return false;
    };
    let Ok(mut mac) = <Hmac<Sha1> as KeyInit>::new_from_slice(&salt) else {
        return false;
    };
    mac.update(name.as_bytes());
    mac.verify_slice(&hash).is_ok()
}

/// Case-insensitive glob with `*` (any run) and `?` (any one character).
fn glob_matches(pattern: &str, name: &str) -> bool {
    crate::wildcard::matches_str_ci(pattern, name)
}
