use std::collections::{BTreeSet, HashMap, HashSet};

use serde_json::{Map, Value};

use super::{
    decode_text, portable_key_path, ssh_address, valid_label, ConfigHost, ImportIssue,
    ImportProblem, ParsedConfig,
};
use crate::forward::{ForwardDraft, ForwardKind};

/// The id of electerm's own top-level group, which holds the bookmarks the
/// user filed nowhere else; its bookmarks import without a Group.
const DEFAULT_GROUP_ID: &str = "default";

/// Reads the SSH bookmarks of an electerm bookmarks export: a JSON object of
/// `bookmarks` and `bookmarkGroups` (or a bare list of bookmarks). A group
/// lists its bookmarks in `bookmarkIds` and its subgroups in
/// `bookmarkGroupIds`; they become nested Groups. A bookmark without a saved
/// username uses the supplied local username. Saved passwords, passphrases
/// and keys are never read; the bookmark reports them as omitted.
pub fn parse_electerm(bytes: &[u8], local_user: &str) -> ParsedConfig {
    let mut parsed = ParsedConfig::default();
    let Some((bookmarks, groups)) = export(bytes) else {
        parsed
            .issues
            .push(issue("", true, ImportProblem::ElectermFile));
        return parsed;
    };
    let groups = GroupTree::new(&groups);
    for bookmark in bookmarks {
        let Value::Object(settings) = bookmark else {
            parsed
                .issues
                .push(issue("", true, ImportProblem::ElectermSession));
            continue;
        };
        let entry = entry_name(&settings);
        match parse_bookmark(&settings, &groups, local_user) {
            Ok((host, problems)) => {
                let issues: Vec<_> = problems
                    .into_iter()
                    .map(|problem| issue(&host.name, false, problem))
                    .collect();
                parsed.push_host(host, issues);
            }
            Err(problem) => parsed.issues.push(issue(&entry, true, problem)),
        }
    }
    parsed
}

/// The text is an electerm bookmarks export: an object whose `bookmarks`
/// list sits beside a `bookmarkGroups` list or holds a bookmark (an object
/// naming a `host`, `url` or `path`).
pub(super) fn looks_like_export(text: &str) -> bool {
    let Ok(Value::Object(export)) = serde_json::from_str(text) else {
        return false;
    };
    let Some(Value::Array(bookmarks)) = export.get("bookmarks") else {
        return false;
    };
    export.get("bookmarkGroups").is_some_and(Value::is_array)
        || bookmarks
            .iter()
            .filter_map(Value::as_object)
            .any(|bookmark| {
                ["host", "url", "path"]
                    .iter()
                    .any(|key| bookmark.contains_key(*key))
            })
}

/// The bookmarks and groups of an export.
fn export(bytes: &[u8]) -> Option<(Vec<Value>, Vec<Value>)> {
    match serde_json::from_str(&decode_text(bytes)?).ok()? {
        Value::Array(bookmarks) => Some((bookmarks, Vec::new())),
        Value::Object(mut export) => {
            let Value::Array(bookmarks) = export.remove("bookmarks")? else {
                return None;
            };
            let groups = match export.remove("bookmarkGroups") {
                Some(Value::Array(groups)) => groups,
                _ => Vec::new(),
            };
            Some((bookmarks, groups))
        }
        _ => None,
    }
}

fn issue(entry: &str, dropped: bool, problem: ImportProblem) -> ImportIssue {
    ImportIssue {
        entry: entry.to_owned(),
        line: None,
        dropped,
        problem,
    }
}

fn text<'a>(settings: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    settings
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

/// The bookmark's title, else what it connects to, as electerm lists it.
fn entry_name(settings: &Map<String, Value>) -> String {
    ["title", "host", "url", "path"]
        .iter()
        .find_map(|key| text(settings, key))
        .filter(|name| valid_label(name))
        .unwrap_or_default()
        .to_owned()
}

/// The bookmark connects over SSH: its `type` says so, or it has none (as
/// in older bookmarks) and names a host.
fn is_ssh(settings: &Map<String, Value>) -> bool {
    match text(settings, "type") {
        Some(kind) => kind.eq_ignore_ascii_case("ssh"),
        None => text(settings, "host").is_some(),
    }
}

fn parse_bookmark(
    settings: &Map<String, Value>,
    groups: &GroupTree,
    local_user: &str,
) -> Result<(ConfigHost, Vec<ImportProblem>), ImportProblem> {
    if !is_ssh(settings) {
        return Err(if text(settings, "type").is_some() {
            ImportProblem::ElectermUnsupportedSession
        } else {
            ImportProblem::ElectermSession
        });
    }
    let name = entry_name(settings);
    if name.is_empty() {
        return Err(ImportProblem::ElectermSession);
    }
    let address = text(settings, "host")
        .and_then(ssh_address)
        .ok_or(ImportProblem::ElectermSession)?;
    let user = text(settings, "username");
    if user.is_some_and(|user| !valid_label(user) || user.contains([':', '/', '@'])) {
        return Err(ImportProblem::ElectermSession);
    }
    let port = port(settings.get("port"))?;
    let group_path = text(settings, "id").map_or(Ok(Vec::new()), |id| groups.path_of(id))?;

    let mut problems = Vec::new();
    if CREDENTIALS
        .iter()
        .any(|key| settings.get(*key).is_some_and(configured))
    {
        problems.push(ImportProblem::ElectermCredentials);
    }
    if user.is_none() {
        problems.push(ImportProblem::ElectermDefaultUser);
    }
    let identity_file = text(settings, "privateKeyPath").and_then(portable_key_path);
    let key_given = ["privateKey", "privateKeyPath"]
        .iter()
        .any(|key| settings.get(*key).is_some_and(configured));
    if key_given && identity_file.is_none() {
        problems.push(ImportProblem::ElectermKeyPath);
    }
    let (forwards, unmapped) = tunnels(settings.get("sshTunnels"));
    if unmapped {
        problems.push(ImportProblem::ElectermUnsupportedTunnel);
    }
    let proxy_command = text(settings, "proxyCommand").filter(|command| valid_label(command));
    let mut unsupported: BTreeSet<_> = settings
        .iter()
        .filter(|(key, value)| valid_label(key) && unsupported(key, value))
        .map(|(key, _)| key.as_str())
        .collect();
    if proxy_command.is_none() && settings.get("proxyCommand").is_some_and(configured) {
        unsupported.insert("proxyCommand");
    }
    if !unsupported.is_empty() {
        problems.push(ImportProblem::ElectermUnsupportedSettings {
            settings: unsupported.into_iter().collect::<Vec<_>>().join(", "),
        });
    }

    let host = ConfigHost {
        name,
        address: address.to_owned(),
        port,
        user: user.unwrap_or(local_user).to_owned(),
        identity_file,
        identities_only: false,
        forward_agent: settings
            .get("agentForward")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        keepalive_seconds: None,
        jump_host: None,
        proxy_command: proxy_command.map(str::to_owned),
        forwards,
        group_path,
    };
    Ok((host, problems))
}

/// A port as electerm saves it (a number, or text typed in a form); none
/// means 22.
fn port(value: Option<&Value>) -> Result<u16, ImportProblem> {
    match value {
        None | Some(Value::Null) => Ok(22),
        Some(Value::String(text)) if text.trim().is_empty() => Ok(22),
        Some(value) => port_number(value).ok_or(ImportProblem::ElectermInvalidPort),
    }
}

fn port_number(value: &Value) -> Option<u16> {
    any_port_number(value).filter(|&port| port != 0)
}

/// A port number, 0 included.
fn any_port_number(value: &Value) -> Option<u16> {
    let port = match value {
        Value::Number(number) => number.as_u64(),
        Value::String(text) => text.trim().parse().ok(),
        _ => None,
    };
    port.and_then(|port| u16::try_from(port).ok())
}

/// The tunnels electerm opens with the session, as Port forwards started
/// whenever the Host connects, and whether any could not be mapped (a SOCKS
/// proxy on the server, an unknown kind or an invalid port).
fn tunnels(value: Option<&Value>) -> (Vec<ForwardDraft>, bool) {
    let mut forwards = Vec::new();
    let mut unmapped = false;
    for tunnel in value.and_then(Value::as_array).into_iter().flatten() {
        match tunnel.as_object().and_then(tunnel_kind) {
            Some(kind) => forwards.push(ForwardDraft {
                label: tunnel
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|name| valid_label(name))
                    .unwrap_or_default()
                    .to_owned(),
                auto_start: true,
                on_demand: false,
                kind,
            }),
            None => unmapped = true,
        }
    }
    (forwards, unmapped)
}

/// `forwardLocalToRemote` is `ssh -L`, `forwardRemoteToLocal` `ssh -R` and
/// `dynamicForward` `ssh -D`; electerm leaves a blank address at 127.0.0.1.
/// A listening port of 0 lets this machine (or the server) choose.
fn tunnel_kind(tunnel: &Map<String, Value>) -> Option<ForwardKind> {
    let address = |key| match tunnel.get(key) {
        None | Some(Value::Null) => Some("127.0.0.1".to_owned()),
        Some(Value::String(text)) if text.trim().is_empty() => Some("127.0.0.1".to_owned()),
        Some(Value::String(text)) => valid_label(text.trim()).then(|| text.trim().to_owned()),
        Some(_) => None,
    };
    // The listening end may be 0, an automatic port; a target never is.
    let end = |host, port_key, listening: bool| {
        let port = tunnel.get(port_key)?;
        let port = if listening {
            any_port_number(port)
        } else {
            port_number(port)
        };
        Some((address(host)?, port?))
    };
    let local = |listening| end("sshTunnelLocalHost", "sshTunnelLocalPort", listening);
    let remote = |listening| end("sshTunnelRemoteHost", "sshTunnelRemotePort", listening);
    Some(match tunnel.get("sshTunnel")?.as_str()? {
        "forwardLocalToRemote" => {
            let ((bind_address, bind_port), (remote_host, remote_port)) =
                (local(true)?, remote(false)?);
            ForwardKind::Local {
                bind_address,
                bind_port,
                remote_host,
                remote_port,
            }
        }
        "forwardRemoteToLocal" => {
            let ((bind_address, bind_port), (local_host, local_port)) =
                (remote(true)?, local(false)?);
            ForwardKind::Remote {
                bind_address,
                bind_port,
                local_host,
                local_port,
            }
        }
        "dynamicForward" => {
            let (bind_address, bind_port) = local(true)?;
            ForwardKind::Dynamic {
                bind_address,
                bind_port,
            }
        }
        _ => return None,
    })
}

/// electerm's groups by id: who holds each bookmark, and each group's parent.
struct GroupTree<'a> {
    titles: HashMap<&'a str, Option<&'a str>>,
    parents: HashMap<&'a str, &'a str>,
    holders: HashMap<&'a str, &'a str>,
}

impl<'a> GroupTree<'a> {
    fn new(groups: &'a [Value]) -> Self {
        let mut tree = Self {
            titles: HashMap::new(),
            parents: HashMap::new(),
            holders: HashMap::new(),
        };
        for group in groups.iter().filter_map(Value::as_object) {
            let Some(id) = group.get("id").and_then(Value::as_str) else {
                continue;
            };
            let title = group
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|title| valid_label(title));
            tree.titles.entry(id).or_insert(title);
            for bookmark in ids(group.get("bookmarkIds")) {
                tree.holders.entry(bookmark).or_insert(id);
            }
            for child in ids(group.get("bookmarkGroupIds")) {
                if child != DEFAULT_GROUP_ID {
                    tree.parents.entry(child).or_insert(id);
                }
            }
        }
        tree
    }

    /// The Group names from the top level down to the group holding
    /// `bookmark`; empty when no group (or only electerm's default one)
    /// holds it. A loop of groups is cut where it closes.
    fn path_of(&self, bookmark: &str) -> Result<Vec<String>, ImportProblem> {
        let mut path = Vec::new();
        let mut seen = HashSet::new();
        let mut group = self.holders.get(bookmark).copied();
        while let Some(id) = group.filter(|id| seen.insert(*id)) {
            if id != DEFAULT_GROUP_ID {
                let title = self
                    .titles
                    .get(id)
                    .copied()
                    .flatten()
                    .ok_or(ImportProblem::ElectermInvalidGroup)?;
                path.push(title.to_owned());
            }
            group = self.parents.get(id).copied();
        }
        path.reverse();
        Ok(path)
    }
}

fn ids(value: Option<&Value>) -> impl Iterator<Item = &str> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

/// A value that sets something: not empty, `null` or `false`. Start-up
/// scripts count only when one has a script (a new bookmark has an empty one).
fn configured(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::String(text) => !text.trim().is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Object(fields) => !fields.is_empty(),
        _ => true,
    }
}

/// Settings that hold a saved login: never read, reported as omitted.
const CREDENTIALS: &[&str] = &["password", "passphrase", "privateKey", "interactiveValues"];

/// Settings read into the Host.
const MAPPED: &[&str] = &[
    "id",
    "type",
    "title",
    "host",
    "port",
    "username",
    "privateKeyPath",
    "agentForward",
    "proxyCommand",
    "sshTunnels",
];

/// Settings that mean nothing for a saved Host here: how electerm draws and
/// files its own bookmarks, which auth methods it tries (all of them are
/// tried here) and the local side's start directory.
const IGNORED: &[&str] = &[
    "authType",
    "category",
    "color",
    "icon",
    "term",
    "encode",
    "envLang",
    "displayRaw",
    "enableSsh",
    "enableSftp",
    "useSshAgent",
    "sshAgent",
    "startDirectoryLocal",
    "terminalBackground",
];

/// A setting this import leaves out that the user may miss.
fn unsupported(key: &str, value: &Value) -> bool {
    if MAPPED.contains(&key) || IGNORED.contains(&key) || CREDENTIALS.contains(&key) {
        return false;
    }
    if key == "runScripts" {
        return value.as_array().is_some_and(|scripts| {
            scripts.iter().any(|script| {
                script
                    .get("script")
                    .and_then(Value::as_str)
                    .is_some_and(|script| !script.trim().is_empty())
            })
        });
    }
    configured(value)
}
