//! SshConfigImporter: reads OpenSSH's `~/.ssh/config` into Hosts.
//!
//! [`parse`] is a pure function: config text in, the Hosts it describes plus
//! what could not be understood out. Reading `Include`d files is left to the
//! caller's resolver ([`FsIncludes`] for the real file system), so tests feed
//! it from memory. [`crate::hosts::HostStore::import_config`] then saves
//! the result, skipping Hosts whose name is already taken.
//!
//! Understood: `Host` blocks with patterns (`*`, `?`, `!`), settings before
//! the first `Host`, OpenSSH's "first value obtained wins" across every
//! matching block (so a trailing `Host *` supplies defaults), `HostName`,
//! `Port`, `User`, `IdentityFile` (the first one), `IdentitiesOnly`, `ForwardAgent`,
//! `ForwardX11` with `ForwardX11Trusted`, `ServerAliveInterval`, `ProxyJump` (as Jump hosts), `Include`, `LocalForward`,
//! `RemoteForward` and `DynamicForward` (as auto-start Port forward rules, since `ssh` sets
//! them up on every connect), and `ProxyCommand` as shell command text;
//! `Match` blocks are reported and ignored; other directives are ignored.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

use crate::forward::{ForwardDraft, ForwardKind, LOOPBACK, REMOTE_LOOPBACK};
use crate::proxy::normalize_command;
use crate::ssh_config_export::HEADER;

pub use crate::host_import::{ConfigHost, ImportIssue, ImportProblem, ParsedConfig};

/// What the parse needs to know about the machine it runs on.
#[derive(Debug, Clone)]
pub struct ParseContext {
    /// The user to log in as when the config names none (as `ssh` does).
    pub local_user: String,
}

/// One file an `Include` pattern matched.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IncludedFile {
    pub name: String,
    pub text: String,
}

/// OpenSSH's limit on nested `Include`s.
pub(crate) const MAX_INCLUDE_DEPTH: usize = 16;
const MAX_CONFIG_BYTES: u64 = 512 * 1024;
const MAX_INCLUDE_FILES: usize = 256;

/// Parses config `text`. `includes` resolves one `Include` pattern to the
/// files it matches (none is fine), or says why it cannot.
pub fn parse(
    text: &str,
    ctx: &ParseContext,
    includes: &mut dyn FnMut(&str) -> Result<Vec<IncludedFile>, String>,
) -> ParsedConfig {
    parse_config(text, ctx, includes).parsed
}

/// The resolved user config and the literal aliases declared by `Host`.
/// The resolved entries can also contain implicitly created ProxyJump hops.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserConfig {
    pub(crate) parsed: ParsedConfig,
    pub(crate) aliases: Vec<String>,
}

fn parse_config(
    text: &str,
    ctx: &ParseContext,
    includes: &mut dyn FnMut(&str) -> Result<Vec<IncludedFile>, String>,
) -> UserConfig {
    let mut reader = Reader {
        blocks: vec![Block {
            selector: Selector::All,
            directives: Vec::new(),
        }],
        aliases: Vec::new(),
        seen_aliases: HashSet::new(),
        issues: Vec::new(),
        x11_undecided: false,
        includes,
    };
    reader.read(text, 0);
    let Reader {
        blocks,
        aliases,
        mut issues,
        x11_undecided,
        ..
    } = reader;
    let config = Config::new(blocks, x11_undecided, ctx);
    let mut hosts = Hosts::default();
    for alias in &aliases {
        match config.alias_host(alias) {
            Ok((host, notes)) => {
                hosts.add(host.host, host.proxy, true);
                issues.extend(notes.into_iter().map(|problem| ImportIssue {
                    line: None,
                    entry: alias.clone(),
                    dropped: false,
                    problem,
                }));
            }
            Err(problem) => {
                hosts.dropped.insert(alias.clone());
                issues.push(ImportIssue {
                    line: None,
                    entry: alias.clone(),
                    dropped: true,
                    problem,
                });
            }
        }
    }
    issues.extend(hosts.link_jumps(&config));
    let mut parsed = ParsedConfig {
        hosts: hosts.list.into_iter().map(|h| h.host).collect(),
        issues,
        host_issues: Vec::new(),
    };
    parsed.link_issues_by_name();
    UserConfig { parsed, aliases }
}

// --- Reading: lines into blocks -------------------------------------------

enum Selector {
    /// Settings before the first `Host` line.
    All,
    Patterns(Vec<String>),
    /// A `Match` block: never applied.
    Never,
}

impl Selector {
    fn matches(&self, alias: &str) -> bool {
        match self {
            Self::All => true,
            Self::Never => false,
            Self::Patterns(patterns) => {
                let mut any = false;
                for pattern in patterns {
                    let (negated, pattern) = match pattern.strip_prefix('!') {
                        Some(rest) => (true, rest),
                        None => (false, pattern.as_str()),
                    };
                    let hit = if pattern.contains(['*', '?']) {
                        crate::wildcard::matches_str_ci(pattern, alias)
                    } else {
                        pattern.eq_ignore_ascii_case(alias)
                    };
                    if hit {
                        if negated {
                            return false;
                        }
                        any = true;
                    }
                }
                any
            }
        }
    }
}

struct Block {
    selector: Selector,
    directives: Vec<Directive>,
}

struct Directive {
    /// Lower-cased.
    keyword: String,
    args: Vec<String>,
}

impl Directive {
    fn value(&self) -> String {
        self.args.join(" ")
    }

    fn sets_x11(&self) -> bool {
        matches!(&self.keyword[..], "forwardx11" | "forwardx11trusted")
    }
}

struct Reader<'a> {
    blocks: Vec<Block>,
    aliases: Vec<String>,
    seen_aliases: HashSet<String>,
    issues: Vec<ImportIssue>,
    /// X11 forwarding is set where this reader cannot tell for which Hosts:
    /// in a `Match` block, or in a block of a file included for some only.
    x11_undecided: bool,
    includes: &'a mut dyn FnMut(&str) -> Result<Vec<IncludedFile>, String>,
}

impl Reader<'_> {
    fn read(&mut self, text: &str, depth: usize) {
        for line in text.lines() {
            let Some((keyword, raw)) = split_line(line) else {
                continue;
            };
            match keyword.as_str() {
                "host" => {
                    let args = split_args(raw);
                    for pattern in &args {
                        let literal = !pattern.starts_with('!') && !pattern.contains(['*', '?']);
                        if literal && self.seen_aliases.insert(pattern.clone()) {
                            self.aliases.push(pattern.clone());
                        }
                    }
                    self.start(Selector::Patterns(args));
                }
                "match" => {
                    self.issues.push(ImportIssue {
                        line: None,
                        entry: line.trim().to_owned(),
                        dropped: false,
                        problem: ImportProblem::Unsupported {
                            directive: "Match".into(),
                        },
                    });
                    self.start(Selector::Never);
                }
                "include" => {
                    for pattern in &split_args(raw) {
                        self.include(pattern, depth);
                    }
                }
                _ => {
                    // ProxyCommand's entire value is shell syntax, including its quotes.
                    let args = if keyword == "proxycommand" {
                        vec![raw.to_owned()]
                    } else {
                        split_args(raw)
                    };
                    let directive = Directive { keyword, args };
                    if directive.sets_x11() && matches!(self.current().selector, Selector::Never) {
                        self.x11_undecided = true;
                    }
                    self.current().directives.push(directive);
                }
            }
        }
    }

    fn start(&mut self, selector: Selector) {
        self.blocks.push(Block {
            selector,
            directives: Vec::new(),
        });
    }

    fn current(&mut self) -> &mut Block {
        self.blocks.last_mut().expect("there is always a block")
    }

    /// Reads the included files in place. Lines after the `Include` still
    /// belong to the block it stands in, even if the files opened new ones.
    fn include(&mut self, pattern: &str, depth: usize) {
        let failed = |reason: String| ImportIssue {
            line: None,
            entry: format!("Include {pattern}"),
            dropped: false,
            problem: ImportProblem::IncludeFailed { reason },
        };
        if depth + 1 >= MAX_INCLUDE_DEPTH {
            self.issues
                .push(failed("includes are nested too deeply".into()));
            return;
        }
        let files = match (self.includes)(pattern) {
            Ok(files) => files,
            Err(reason) => {
                self.issues.push(failed(reason));
                return;
            }
        };
        let blocks_before = self.blocks.len();
        let outer = match &self.current().selector {
            Selector::All => Selector::All,
            Selector::Never => Selector::Never,
            Selector::Patterns(p) => Selector::Patterns(p.clone()),
        };
        let for_all = match &outer {
            Selector::All => true,
            Selector::Never => false,
            Selector::Patterns(p) => matches!(&p[..], [all] if all == "*"),
        };
        for file in files {
            self.read(&file.text, depth + 1);
        }
        let mut included = self.blocks[blocks_before..]
            .iter()
            .flat_map(|block| &block.directives);
        if !for_all && included.any(Directive::sets_x11) {
            self.x11_undecided = true;
        }
        if self.blocks.len() != blocks_before {
            self.start(outer);
        }
    }
}

/// A config line as its lower-cased keyword and its arguments; `None` for
/// blank lines and comments.
pub(crate) fn split_line(line: &str) -> Option<(String, &str)> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let end = line
        .find(|c: char| c.is_whitespace() || c == '=')
        .unwrap_or(line.len());
    let keyword = line[..end].to_lowercase();
    let rest = line[end..].trim_start();
    let rest = rest.strip_prefix('=').unwrap_or(rest);
    Some((keyword, rest.trim_start()))
}

/// Splits OpenSSH arguments on whitespace, respecting quotes, escapes, and comments.
pub(crate) fn split_args(text: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut chars = text.chars().peekable();
    loop {
        while chars.next_if(|c| c.is_whitespace()).is_some() {}
        match chars.peek() {
            None | Some('#') => return args,
            _ => {}
        }
        let mut arg = String::new();
        let mut quote = None;
        while let Some(c) = chars.next() {
            if c == '\\' {
                match chars.next_if(|next| {
                    matches!(next, '\'' | '"' | '\\') || (quote.is_none() && *next == ' ')
                }) {
                    Some(escaped) => arg.push(escaped),
                    None => arg.push(c),
                }
            } else if quote == Some(c) {
                quote = None;
            } else if quote.is_none() && matches!(c, '\'' | '"') {
                quote = Some(c);
            } else if quote.is_none() && c.is_whitespace() {
                break;
            } else {
                arg.push(c);
            }
        }
        args.push(arg);
    }
}

// --- Resolving: the settings that apply to one alias ----------------------

enum Proxy {
    Jump(String),
    Command(String),
}

#[derive(Default)]
struct Settings {
    host_name: Option<String>,
    port: Option<String>,
    user: Option<String>,
    identity_file: Option<String>,
    identities_only: Option<String>,
    forward_agent: Option<String>,
    forward_x11: Option<String>,
    forward_x11_trusted: Option<String>,
    /// See [`Reader::x11_undecided`].
    x11_undecided: bool,
    server_alive_interval: Option<String>,
    /// `None` inside: `ProxyJump none` / `ProxyCommand none`.
    proxy: Option<Option<Proxy>>,
    /// In order, with their keyword.
    forwards: Vec<(&'static str, String)>,
}

impl Settings {
    fn proxy_command(&self) -> Result<Option<String>, ImportProblem> {
        match &self.proxy {
            Some(Some(Proxy::Command(command))) => {
                normalize_command(command)
                    .map(Some)
                    .map_err(|_| ImportProblem::InvalidValue {
                        directive: "ProxyCommand".into(),
                        value: command.clone(),
                    })
            }
            _ => Ok(None),
        }
    }

    /// Whether X11 is forwarded, as trusted, or why the config's X11
    /// forwarding is left off. That is no reason to lose the Host.
    fn trusted_x11(&self) -> Result<bool, ImportProblem> {
        let flag = |directive: &str, value: &Option<String>| match value.as_deref() {
            Some(value) if value.eq_ignore_ascii_case("true") => Ok(true),
            Some(value) if value.eq_ignore_ascii_case("false") => Ok(false),
            value => yes_or_no(directive, value),
        };
        let trusted = flag("ForwardX11Trusted", &self.forward_x11_trusted)?;
        match flag("ForwardX11", &self.forward_x11)? {
            true if !trusted => Err(ImportProblem::UntrustedX11Forwarding),
            // It may be what turns it off for this Host.
            true if self.x11_undecided => Err(ImportProblem::Unsupported {
                directive: "Match/Include … ForwardX11".into(),
            }),
            forward => Ok(forward),
        }
    }
}

fn yes_or_no(directive: &str, value: Option<&str>) -> Result<bool, ImportProblem> {
    match value {
        None => Ok(false),
        Some(value) if value.eq_ignore_ascii_case("yes") => Ok(true),
        Some(value) if value.eq_ignore_ascii_case("no") => Ok(false),
        Some(value) => Err(ImportProblem::InvalidValue {
            directive: directive.into(),
            value: value.into(),
        }),
    }
}

fn server_alive_interval(value: Option<&str>) -> Result<Option<u32>, ImportProblem> {
    value
        .map(|raw| {
            parse_time_seconds(raw).ok_or_else(|| ImportProblem::InvalidValue {
                directive: "ServerAliveInterval".into(),
                value: raw.into(),
            })
        })
        .transpose()
}

/// OpenSSH accepts plain seconds and sequences of time units such as `1m15s`.
/// Its interval is returned as a signed integer, truncating fractional seconds.
fn parse_time_seconds(raw: &str) -> Option<u32> {
    if raw.is_empty() {
        return None;
    }
    let mut total = 0.0;
    let mut seen_seconds = false;
    for part in raw.split_inclusive(|ch: char| !ch.is_ascii_digit() && ch != '.') {
        let unit = part.as_bytes().last()?.to_ascii_lowercase();
        let (number, multiplier) = if unit.is_ascii_digit() {
            (part, 1.0)
        } else {
            let multiplier = match unit {
                b's' => 1.0,
                b'm' => 60.0,
                b'h' => 3600.0,
                b'd' => 86_400.0,
                b'w' => 604_800.0,
                _ => return None,
            };
            (&part[..part.len() - 1], multiplier)
        };
        if multiplier == 1.0 && std::mem::replace(&mut seen_seconds, true) {
            return None;
        }
        if number.ends_with('.') || (multiplier != 1.0 && number.contains('.')) {
            return None;
        }
        total += number.parse::<f64>().ok()? * multiplier;
    }
    (total <= f64::from(i32::MAX)).then_some(total as u32)
}

/// A resolved alias, before its Jump hosts are linked.
struct Pending {
    host: ConfigHost,
    /// The raw `ProxyJump` value.
    proxy: Option<String>,
}

struct Config<'a> {
    blocks: Vec<Block>,
    /// Lowercase literal alias -> block indices with pure-literal `Host` selectors.
    exact_blocks: HashMap<String, Vec<usize>>,
    /// Block indices with `All`, wildcard, or negated `Host` selectors (sorted ascending).
    dynamic_blocks: Vec<usize>,
    x11_undecided: bool,
    ctx: &'a ParseContext,
}

impl<'a> Config<'a> {
    fn new(blocks: Vec<Block>, x11_undecided: bool, ctx: &'a ParseContext) -> Self {
        let mut exact_blocks: HashMap<String, Vec<usize>> = HashMap::new();
        let mut dynamic_blocks = Vec::new();
        for (idx, block) in blocks.iter().enumerate() {
            match &block.selector {
                Selector::Never => {}
                Selector::All => dynamic_blocks.push(idx),
                Selector::Patterns(patterns) => {
                    let is_dynamic = patterns
                        .iter()
                        .any(|p| p.starts_with('!') || p.contains(['*', '?']));
                    if is_dynamic {
                        dynamic_blocks.push(idx);
                    } else {
                        for p in patterns {
                            let list = exact_blocks.entry(p.to_ascii_lowercase()).or_default();
                            if list.last() != Some(&idx) {
                                list.push(idx);
                            }
                        }
                    }
                }
            }
        }
        Self {
            blocks,
            exact_blocks,
            dynamic_blocks,
            x11_undecided,
            ctx,
        }
    }

    fn settings(&self, alias: &str) -> Settings {
        let mut s = Settings {
            x11_undecided: self.x11_undecided,
            ..Settings::default()
        };
        let set = |slot: &mut Option<String>, d: &Directive| {
            if slot.is_none() {
                *slot = d.args.first().cloned();
            }
        };
        let lower = alias.to_ascii_lowercase();
        let exact = self
            .exact_blocks
            .get(&lower)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let dyn_slice = self.dynamic_blocks.as_slice();
        let (mut ei, mut di) = (0, 0);
        while ei < exact.len() || di < dyn_slice.len() {
            let (idx, matched) = match (exact.get(ei), dyn_slice.get(di)) {
                (Some(&a), Some(&b)) if a < b => {
                    ei += 1;
                    (a, true)
                }
                (Some(&a), Some(&b)) if a == b => {
                    ei += 1;
                    di += 1;
                    (a, true)
                }
                (Some(_), Some(&b)) => {
                    di += 1;
                    (b, self.blocks[b].selector.matches(alias))
                }
                (Some(&a), None) => {
                    ei += 1;
                    (a, true)
                }
                (None, Some(&b)) => {
                    di += 1;
                    (b, self.blocks[b].selector.matches(alias))
                }
                (None, None) => break,
            };
            if !matched {
                continue;
            }
            for d in &self.blocks[idx].directives {
                match d.keyword.as_str() {
                    "hostname" => set(&mut s.host_name, d),
                    "port" => set(&mut s.port, d),
                    "user" => set(&mut s.user, d),
                    "identityfile" => set(&mut s.identity_file, d),
                    "identitiesonly" => set(&mut s.identities_only, d),
                    "forwardagent" => set(&mut s.forward_agent, d),
                    "forwardx11" => set(&mut s.forward_x11, d),
                    "forwardx11trusted" => set(&mut s.forward_x11_trusted, d),
                    "serveraliveinterval" => set(&mut s.server_alive_interval, d),
                    "proxyjump" | "proxycommand" if s.proxy.is_none() => {
                        let value = d.value();
                        s.proxy = Some(if value.eq_ignore_ascii_case("none") {
                            None
                        } else if d.keyword == "proxyjump" {
                            Some(Proxy::Jump(value))
                        } else {
                            Some(Proxy::Command(value))
                        });
                    }
                    "localforward" => s.forwards.push(("LocalForward", d.value())),
                    "remoteforward" => s.forwards.push(("RemoteForward", d.value())),
                    "dynamicforward" => s.forwards.push(("DynamicForward", d.value())),
                    _ => {}
                }
            }
        }
        s
    }

    /// The basic connection settings for `alias` (address, port, user, key).
    fn base(&self, alias: &str, s: &Settings) -> Result<ConfigHost, ImportProblem> {
        let address = match &s.host_name {
            Some(name) => expand(name, &[('h', alias)]),
            None => alias.to_owned(),
        };
        let port = match &s.port {
            Some(raw) => parse_port(raw).ok_or_else(|| ImportProblem::InvalidValue {
                directive: "Port".into(),
                value: raw.clone(),
            })?,
            None => 22,
        };
        let user = s
            .user
            .clone()
            .unwrap_or_else(|| self.ctx.local_user.clone());
        let identity_file = s.identity_file.as_ref().map(|raw| {
            let port = port.to_string();
            PathBuf::from(expand(
                raw,
                &[
                    ('d', "~"),
                    ('u', &self.ctx.local_user),
                    ('r', &user),
                    ('h', &address),
                    ('n', alias),
                    ('p', &port),
                ],
            ))
        });
        Ok(ConfigHost {
            identity_file,
            identities_only: yes_or_no("IdentitiesOnly", s.identities_only.as_deref())?,
            forward_agent: yes_or_no("ForwardAgent", s.forward_agent.as_deref())?,
            forward_x11: s.trusted_x11().unwrap_or(false),
            keepalive_seconds: server_alive_interval(s.server_alive_interval.as_deref())?,
            proxy_command: s.proxy_command()?,
            ..ConfigHost::basic(alias, address, port, user)
        })
    }

    /// The Host for a config alias, with notes on what was left out of it,
    /// or why it cannot be imported.
    fn alias_host(&self, alias: &str) -> Result<(Pending, Vec<ImportProblem>), ImportProblem> {
        let s = self.settings(alias);
        let mut host = self.base(alias, &s)?;
        let x11_problem = s.trusted_x11().err();
        let proxy = match s.proxy {
            Some(Some(Proxy::Jump(value))) => Some(value),
            _ => None,
        };
        let mut notes = Vec::from_iter(x11_problem);
        for (directive, value) in s.forwards {
            let kind = match directive {
                "LocalForward" => parse_local_forward(&value),
                "RemoteForward" => parse_remote_forward(&value),
                _ => parse_dynamic_forward(&value),
            };
            match kind {
                // `ssh` sets up a config's forwards on every connect.
                Some(kind) => host.forwards.push(ForwardDraft {
                    label: String::new(),
                    auto_start: true,
                    on_demand: false,
                    kind,
                }),
                None => notes.push(ImportProblem::InvalidValue {
                    directive: directive.into(),
                    value,
                }),
            }
        }
        Ok((Pending { host, proxy }, notes))
    }
}

/// Replaces `%x` tokens (and `%%`); unknown tokens are kept as written.
fn expand(text: &str, tokens: &[(char, &str)]) -> String {
    let mut out = String::new();
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        if c != '%' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('%') => out.push('%'),
            Some(t) => match tokens.iter().find(|(k, _)| *k == t) {
                Some((_, value)) => out.push_str(value),
                None => {
                    out.push('%');
                    out.push(t);
                }
            },
            None => out.push('%'),
        }
    }
    out
}

fn parse_port(raw: &str) -> Option<u16> {
    raw.parse::<u16>().ok().filter(|&p| p != 0)
}

/// Splits `host:port`, `[v6]:port` or a bare `port` at its last colon.
fn split_host_port(text: &str) -> Option<(Option<String>, u16)> {
    if let Some(rest) = text.strip_prefix('[') {
        let (host, port) = rest.split_once("]:")?;
        return Some((Some(host.to_owned()), parse_port(port)?));
    }
    match text.rsplit_once(':') {
        Some((host, port)) => Some((Some(host.to_owned()), parse_port(port)?)),
        None => Some((None, parse_port(text)?)),
    }
}

/// `[bind_address:]port`, the listening end of a forward: no address is
/// `default`, `*` or an empty one means every interface. Port 0 (an
/// automatic port) only where OpenSSH takes it: `automatic`, for remote
/// forwards, whose server then chooses.
fn parse_listen(text: &str, default: &str, automatic: bool) -> Option<(String, u16)> {
    let (bind, port) = match split_host_port(text) {
        Some(found) => found,
        None if automatic => automatic_listen(text)?,
        None => return None,
    };
    let address = match bind.as_deref() {
        None => default.to_owned(),
        Some("" | "*") => "0.0.0.0".to_owned(),
        Some(other) => other.to_owned(),
    };
    Some((address, port))
}

/// [`split_host_port`] of a listening end on port 0.
fn automatic_listen(text: &str) -> Option<(Option<String>, u16)> {
    let host = if let Some(rest) = text.strip_prefix('[') {
        Some(rest.strip_suffix("]:0")?.to_owned())
    } else if text == "0" {
        None
    } else {
        Some(text.strip_suffix(":0")?.to_owned())
    };
    Some((host, 0))
}

/// `[bind_address:]port host:hostport`: the listening end and the target.
/// Unix sockets are not supported.
fn parse_listen_and_target(
    value: &str,
    default: &str,
    automatic: bool,
) -> Option<((String, u16), (String, u16))> {
    let (listen, target) = value.split_once(' ')?;
    if value.contains('/') {
        return None;
    }
    let listen = parse_listen(listen, default, automatic)?;
    let (host, port) = split_host_port(target.trim())?;
    Some((listen, (host.filter(|h| !h.is_empty())?, port)))
}

/// `LocalForward [bind_address:]port host:hostport`.
fn parse_local_forward(value: &str) -> Option<ForwardKind> {
    let ((bind_address, bind_port), (remote_host, remote_port)) =
        parse_listen_and_target(value, LOOPBACK, false)?;
    Some(ForwardKind::Local {
        bind_address,
        bind_port,
        remote_host,
        remote_port,
    })
}

/// `RemoteForward [bind_address:]port host:hostport`; the server listens on
/// its loopback by default, and chooses the port when it is 0. The SOCKS
/// form (no target) is not supported.
fn parse_remote_forward(value: &str) -> Option<ForwardKind> {
    let ((bind_address, bind_port), (local_host, local_port)) =
        parse_listen_and_target(value, REMOTE_LOOPBACK, true)?;
    Some(ForwardKind::Remote {
        bind_address,
        bind_port,
        local_host,
        local_port,
    })
}

/// `DynamicForward [bind_address:]port`.
fn parse_dynamic_forward(value: &str) -> Option<ForwardKind> {
    if value.contains('/') || value.contains(' ') {
        return None;
    }
    let (bind_address, bind_port) = parse_listen(value, LOOPBACK, false)?;
    Some(ForwardKind::Dynamic {
        bind_address,
        bind_port,
    })
}

// --- Linking: ProxyJump into Jump host references --------------------------

/// One `ProxyJump` hop: `[ssh://][user@]host[:port]`.
struct Hop {
    /// The Host name this hop gets: the alias, or the hop as written.
    name: String,
    host: String,
    user: Option<String>,
    port: Option<u16>,
}

fn parse_hop(raw: &str) -> Option<Hop> {
    let text = raw.strip_prefix("ssh://").unwrap_or(raw);
    let (user, rest) = match text.rsplit_once('@') {
        Some((user, rest)) => (Some(user.to_owned()), rest),
        None => (None, text),
    };
    let (host, port) = if rest.starts_with('[') || rest.matches(':').count() == 1 {
        let (host, port) = split_host_port(rest)?;
        (host?, Some(port))
    } else {
        (rest.to_owned(), None)
    };
    if host.is_empty() || user.as_deref() == Some("") {
        return None;
    }
    Some(Hop {
        name: raw.to_owned(),
        host,
        user,
        port,
    })
}

#[derive(Default)]
struct Hosts {
    list: Vec<Pending>,
    /// Aliases not imported.
    dropped: HashSet<String>,
    /// Which entries are config aliases (the rest are ProxyJump hops).
    aliases: HashSet<String>,
}

impl Hosts {
    fn add(&mut self, host: ConfigHost, proxy: Option<String>, alias: bool) {
        if alias {
            self.aliases.insert(host.name.clone());
        }
        self.list.push(Pending { host, proxy });
    }

    fn index(&self, name: &str) -> Option<usize> {
        self.list.iter().position(|p| p.host.name == name)
    }

    /// Turns each alias's `ProxyJump` into `jump_host` names, adding a Host
    /// for every hop that is not an alias, then drops what cannot connect.
    fn link_jumps(&mut self, config: &Config) -> Vec<ImportIssue> {
        let mut issues = Vec::new();
        let mut failed: Vec<(String, ImportProblem)> = Vec::new();
        let mut at = 0;
        while at < self.list.len() {
            let Some(proxy) = self.list[at].proxy.take() else {
                at += 1;
                continue;
            };
            let name = self.list[at].host.name.clone();
            let mut added = Vec::new();
            match self.hops(config, &proxy, &mut added) {
                Ok(jump) => self.list[at].host.jump_host = Some(jump),
                Err(problem) => failed.push((name, problem)),
            }
            // Hop Hosts go right after the first Host that needs them.
            let count = added.len();
            for (offset, hop) in added.into_iter().enumerate() {
                self.list.insert(
                    at + 1 + offset,
                    Pending {
                        host: hop,
                        proxy: None,
                    },
                );
            }
            at += 1 + count;
        }
        for (name, problem) in failed {
            self.drop_host(&name, problem, &mut issues);
        }
        self.drop_loops(&mut issues);
        self.drop_unreachable(&mut issues);
        issues
    }

    /// Resolves a `ProxyJump` value to the name of the last hop, collecting
    /// new hop Hosts into `added`.
    fn hops(
        &self,
        config: &Config,
        proxy: &str,
        added: &mut Vec<ConfigHost>,
    ) -> Result<String, ImportProblem> {
        let mut previous: Option<String> = None;
        for raw in proxy.split(',').map(str::trim) {
            let hop = parse_hop(raw).ok_or_else(|| ImportProblem::InvalidValue {
                directive: "ProxyJump".into(),
                value: proxy.to_owned(),
            })?;
            let is_alias = hop.user.is_none()
                && hop.port.is_none()
                && (self.aliases.contains(&hop.host) || self.dropped.contains(&hop.host));
            if is_alias {
                if self.dropped.contains(&hop.host) {
                    return Err(ImportProblem::JumpHostUnavailable { hop: hop.host });
                }
                // Only the first hop may keep its own Jump hosts.
                if previous.is_some() {
                    let own = self.own_jump(config, &hop.host);
                    if own != previous {
                        return Err(ImportProblem::JumpChainConflict { hop: hop.host });
                    }
                }
                previous = Some(hop.host);
                continue;
            }
            let s = config.settings(&hop.host);
            let mut host = match config.base(&hop.host, &s) {
                Ok(host) => host,
                Err(ImportProblem::InvalidValue { directive, .. }) if directive == "Port" => {
                    ConfigHost {
                        identities_only: yes_or_no("IdentitiesOnly", s.identities_only.as_deref())?,
                        forward_agent: yes_or_no("ForwardAgent", s.forward_agent.as_deref())?,
                        forward_x11: s.trusted_x11().unwrap_or(false),
                        keepalive_seconds: server_alive_interval(
                            s.server_alive_interval.as_deref(),
                        )?,
                        proxy_command: s.proxy_command()?,
                        ..ConfigHost::basic(
                            hop.host.clone(),
                            hop.host.clone(),
                            22,
                            config.ctx.local_user.clone(),
                        )
                    }
                }
                Err(problem) => return Err(problem),
            };
            host.name = hop.name.clone();
            if let Some(user) = hop.user {
                host.user = user;
            }
            if let Some(port) = hop.port {
                host.port = port;
            }
            host.jump_host = previous.take();
            let existing = self
                .list
                .iter()
                .map(|p| &p.host)
                .chain(added.iter())
                .find(|h| h.name == host.name);
            match existing {
                Some(same) if *same == host => {}
                Some(_) => return Err(ImportProblem::JumpChainConflict { hop: hop.name }),
                None => added.push(host),
            }
            previous = Some(hop.name);
        }
        previous.ok_or_else(|| ImportProblem::InvalidValue {
            directive: "ProxyJump".into(),
            value: proxy.to_owned(),
        })
    }

    /// The direct Jump host alias `name` itself is configured with.
    fn own_jump(&self, config: &Config, name: &str) -> Option<String> {
        if let Some(i) = self.index(name) {
            if let Some(jump) = &self.list[i].host.jump_host {
                return Some(jump.clone());
            }
            if let Some(proxy) = &self.list[i].proxy {
                return proxy.rsplit(',').next().map(|h| h.trim().to_owned());
            }
        }
        match config.settings(name).proxy {
            Some(Some(Proxy::Jump(value))) => value.rsplit(',').next().map(|h| h.trim().to_owned()),
            _ => None,
        }
    }

    fn drop_host(&mut self, name: &str, problem: ImportProblem, issues: &mut Vec<ImportIssue>) {
        if let Some(i) = self.index(name) {
            self.list.remove(i);
            self.dropped.insert(name.to_owned());
            issues.push(ImportIssue {
                line: None,
                entry: name.to_owned(),
                dropped: true,
                problem,
            });
        }
    }

    fn drop_loops(&mut self, issues: &mut Vec<ImportIssue>) {
        let jumps: HashMap<String, String> = self
            .list
            .iter()
            .filter_map(|p| Some((p.host.name.clone(), p.host.jump_host.clone()?)))
            .collect();
        let looping: Vec<String> = self
            .list
            .iter()
            .map(|p| p.host.name.clone())
            .filter(|start| {
                let mut current = start;
                for _ in 0..jumps.len() {
                    match jumps.get(current) {
                        Some(next) if next == start => return true,
                        Some(next) => current = next,
                        None => return false,
                    }
                }
                false
            })
            .collect();
        for name in looping {
            self.drop_host(&name, ImportProblem::JumpHostLoop, issues);
        }
    }

    fn drop_unreachable(&mut self, issues: &mut Vec<ImportIssue>) {
        loop {
            let names: HashSet<&str> = self.list.iter().map(|p| p.host.name.as_str()).collect();
            let next = self.list.iter().find_map(|p| {
                let jump = p.host.jump_host.as_ref()?;
                (!names.contains(jump.as_str()) && self.dropped.contains(jump))
                    .then(|| (p.host.name.clone(), jump.clone()))
            });
            let Some((name, hop)) = next else { return };
            self.drop_host(&name, ImportProblem::JumpHostUnavailable { hop }, issues);
        }
    }
}

// --- Reading the real files ------------------------------------------------

/// Resolves `Include` patterns on the file system the way `ssh` does for the
/// user's config: relative to `~/.ssh`, with home path and glob expansion.
pub struct FsIncludes {
    pub home: PathBuf,
}

impl FsIncludes {
    pub fn resolve(&self, pattern: &str) -> Result<Vec<IncludedFile>, String> {
        let mut files = MAX_INCLUDE_FILES;
        let mut bytes = MAX_CONFIG_BYTES;
        self.resolve_files(pattern, false, &mut files, &mut bytes)
    }

    fn resolve_files(
        &self,
        pattern: &str,
        omit_managed: bool,
        remaining_files: &mut usize,
        remaining_bytes: &mut u64,
    ) -> Result<Vec<IncludedFile>, String> {
        let home = self.home.to_string_lossy();
        let expanded = pattern.replace("${HOME}", &home).replace("%d", &home);
        if expanded.contains("${") || expanded.contains('%') {
            return Err(format!("{pattern}: unsupported dynamic Include"));
        }
        let path = if let Some(rest) = expanded.strip_prefix("~/") {
            self.home.join(rest)
        } else if expanded.starts_with('~') {
            return Err(format!("{pattern}: unsupported home directory"));
        } else {
            self.home.join(".ssh").join(&expanded)
        };
        let mut paths = if expanded.contains(['*', '?', '[']) {
            let path = path.to_str().ok_or("Include path is not UTF-8")?;
            let options = glob::MatchOptions {
                case_sensitive: !cfg!(windows),
                require_literal_leading_dot: true,
                require_literal_separator: true,
            };
            glob::glob_with(path, options)
                .map_err(|error| format!("{pattern}: {error}"))?
                .take(*remaining_files + 1)
                .map(|path| path.map_err(|error| format!("{pattern}: {error}")))
                .collect::<Result<Vec<_>, _>>()?
        } else {
            vec![path]
        };
        *remaining_files = remaining_files
            .checked_sub(paths.len())
            .ok_or("too many OpenSSH Includes")?;
        paths.sort();
        let mut files = Vec::new();
        for path in paths {
            match read_config_file(&path, remaining_bytes, omit_managed) {
                Ok(Some(text)) => {
                    files.push(IncludedFile {
                        name: path.display().to_string(),
                        text,
                    });
                }
                Ok(None) => {}
                Err(error) => return Err(format!("{}: {error}", path.display())),
            }
        }
        Ok(files)
    }
}

/// Read a regular config file without following a path into an unbounded stream.
fn read_config_file(
    path: &Path,
    remaining_bytes: &mut u64,
    omit_managed: bool,
) -> io::Result<Option<String>> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(rustix::fs::OFlags::NONBLOCK.bits() as i32);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("OpenSSH config is not a regular file"));
    }
    let mut reader = BufReader::new(file);
    if omit_managed && reader.fill_buf()?.starts_with(HEADER.as_bytes()) {
        return Ok(None);
    }
    let mut text = String::new();
    reader
        .take(*remaining_bytes + 1)
        .read_to_string(&mut text)?;
    *remaining_bytes = remaining_bytes
        .checked_sub(text.len() as u64)
        .ok_or_else(|| io::Error::other("OpenSSH config exceeds the size limit"))?;
    Ok(Some(text))
}

/// Reads and parses the user's `~/.ssh/config` under `home`; a missing file
/// is an empty config.
pub fn parse_user_config(home: &Path, ctx: &ParseContext) -> std::io::Result<ParsedConfig> {
    read_user_config(home, ctx).map(|user| user.parsed)
}

/// Reads a user config without considering any fragments generated by SSH Astra.
pub fn read_user_config(home: &Path, ctx: &ParseContext) -> std::io::Result<UserConfig> {
    let path = home.join(".ssh").join("config");
    let mut remaining_bytes = MAX_CONFIG_BYTES;
    let mut remaining_files = MAX_INCLUDE_FILES;
    let text = read_config_file(&path, &mut remaining_bytes, true)?.unwrap_or_default();
    let includes = FsIncludes {
        home: home.to_path_buf(),
    };
    Ok(parse_config(&text, ctx, &mut |pattern| {
        includes.resolve_files(pattern, true, &mut remaining_files, &mut remaining_bytes)
    }))
}
