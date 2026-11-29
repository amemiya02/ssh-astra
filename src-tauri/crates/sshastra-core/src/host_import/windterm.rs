use std::collections::BTreeSet;

use serde_json::{Map, Value};

use super::{
    decode_text, portable_key_path, ssh_address, valid_label, ConfigHost, ImportIssue,
    ImportProblem, ParsedConfig,
};

/// Reads the SSH sessions of a WindTerm session file (`user.sessions`: a JSON
/// list of sessions, each an object of `session.*`, `ssh.*`, ... settings).
/// `session.group` names nested Groups with `>`. A session without a saved
/// username uses the supplied local username. Saved logins (`autoLogin`,
/// `oneKey`) are never read; the session reports them as omitted.
pub fn parse_windterm(bytes: &[u8], local_user: &str) -> ParsedConfig {
    let mut parsed = ParsedConfig::default();
    let Some(sessions) = session_list(bytes) else {
        parsed
            .issues
            .push(issue("", true, ImportProblem::WindtermFile));
        return parsed;
    };
    for session in sessions {
        let Value::Object(settings) = session else {
            parsed
                .issues
                .push(issue("", true, ImportProblem::WindtermSession));
            continue;
        };
        let entry = entry_name(&settings);
        match parse_session(&settings, local_user) {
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

/// The text is a WindTerm session file: a JSON list holding a session.
pub(super) fn looks_like_sessions(text: &str) -> bool {
    serde_json::from_str::<Vec<Value>>(text).is_ok_and(|sessions| {
        sessions.iter().any(|session| {
            session.as_object().is_some_and(|settings| {
                settings.contains_key("session.protocol") || settings.contains_key("session.target")
            })
        })
    })
}

fn session_list(bytes: &[u8]) -> Option<Vec<Value>> {
    serde_json::from_str(&decode_text(bytes)?).ok()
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

/// The session's label, else its target, as the session tree shows it.
fn entry_name(settings: &Map<String, Value>) -> String {
    text(settings, "session.label")
        .or_else(|| text(settings, "session.target"))
        .filter(|name| valid_label(name))
        .unwrap_or_default()
        .to_owned()
}

fn parse_session(
    settings: &Map<String, Value>,
    local_user: &str,
) -> Result<(ConfigHost, Vec<ImportProblem>), ImportProblem> {
    let protocol = text(settings, "session.protocol").ok_or(ImportProblem::WindtermSession)?;
    if !protocol.eq_ignore_ascii_case("ssh") {
        return Err(ImportProblem::WindtermUnsupportedSession);
    }
    let name = entry_name(settings);
    if name.is_empty() {
        return Err(ImportProblem::WindtermSession);
    }
    let target = text(settings, "session.target").ok_or(ImportProblem::WindtermSession)?;
    let (user, address) = match target.rsplit_once('@') {
        Some((user, address)) => (Some(user), address),
        None => (None, target),
    };
    let address = ssh_address(address).ok_or(ImportProblem::WindtermSession)?;
    if user.is_some_and(|user| !valid_label(user) || user.contains([':', '/'])) {
        return Err(ImportProblem::WindtermSession);
    }
    let port = port(settings.get("session.port"))?;
    let group_path = group_path(text(settings, "session.group"))?;

    let mut problems = Vec::new();
    if settings
        .iter()
        .any(|(key, value)| credential(key) && configured(value))
    {
        problems.push(ImportProblem::WindtermCredentials);
    }
    if user.is_none() {
        problems.push(ImportProblem::WindtermDefaultUser);
    }
    let keys: Vec<_> = settings
        .iter()
        .filter(|(key, value)| identity_key(key) && configured(value))
        .map(|(_, value)| value.as_str().map(str::trim))
        .collect();
    let identity_file = keys.iter().flatten().find_map(|key| portable_key_path(key));
    if !keys.is_empty() && identity_file.is_none() {
        problems.push(ImportProblem::WindtermKeyPath);
    }
    let unsupported: BTreeSet<_> = settings
        .iter()
        .filter(|(key, value)| valid_label(key) && unsupported(key, value))
        .map(|(key, _)| key.as_str())
        .collect();
    if !unsupported.is_empty() {
        problems.push(ImportProblem::WindtermUnsupportedSettings {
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
            .get("ssh.agentForwarding")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        keepalive_seconds: settings
            .get("session.keepAlive")
            .and_then(Value::as_u64)
            .and_then(|seconds| u32::try_from(seconds).ok()),
        jump_host: None,
        proxy_command: None,
        forwards: Vec::new(),
        group_path,
    };
    Ok((host, problems))
}

fn port(value: Option<&Value>) -> Result<u16, ImportProblem> {
    let port = match value {
        None | Some(Value::Null) => return Ok(22),
        Some(Value::Number(number)) => number.as_u64(),
        Some(Value::String(text)) => text.trim().parse().ok(),
        Some(_) => None,
    };
    port.and_then(|port| u16::try_from(port).ok())
        .filter(|&port| port != 0)
        .ok_or(ImportProblem::WindtermInvalidPort)
}

fn group_path(value: Option<&str>) -> Result<Vec<String>, ImportProblem> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    value
        .split('>')
        .map(str::trim)
        .map(|part| {
            valid_label(part)
                .then(|| part.to_owned())
                .ok_or(ImportProblem::WindtermInvalidGroup)
        })
        .collect()
}

/// A value that sets something: not empty, `null` or `false`.
fn configured(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::String(text) => !text.trim().is_empty(),
        _ => true,
    }
}

/// A setting that holds or points to a saved login. The `ssh.auth*`
/// switches only say which methods to try.
fn credential(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    !key.starts_with("ssh.auth")
        && [
            "autologin",
            "onekey",
            "password",
            "passphrase",
            "secret",
            "token",
            "credential",
        ]
        .iter()
        .any(|word| key.contains(word))
}

/// `ssh.identityFilePath`, or its per-system form such as `.macos`.
fn identity_key(key: &str) -> bool {
    key == "ssh.identityFilePath" || key.starts_with("ssh.identityFilePath.")
}

/// Settings read into the Host.
const MAPPED: &[&str] = &[
    "session.label",
    "session.target",
    "session.port",
    "session.protocol",
    "session.group",
    "session.keepAlive",
    "ssh.agentForwarding",
];

/// Settings that mean nothing for a saved Host here: how WindTerm draws,
/// logs and tunes its own sessions, and which auth methods it tries (all of
/// them are tried here).
const IGNORED: &[&str] = &[
    "session.uuid",
    "session.icon",
    "session.system",
    "session.term",
    "session.charset",
    "session.dataType",
    "session.allowRemoteReadClipboard",
    "session.allowRemoteWriteClipboard",
    "session.autoExecutionDelay",
    "session.connectionTimeout",
    "session.tcpKeepAlive",
    "session.tcpLowDelay",
    "session.tcpReceiveBufferSize",
    "session.tcpSendBufferSize",
    "session.proxyDns",
    "session.proxyWorkingDirectory",
    "ssh.sftp",
    "ssh.sysmon",
    "ssh.rekeyDataLimit",
    "ssh.rekeyTimeLimit",
    "ssh.verifyServerFingerprint",
];

const IGNORED_PREFIXES: &[&str] = &[
    "session.log",
    "ssh.auth",
    "terminal.",
    "window.",
    "filer.",
    "sftp.",
    "transfer.",
    "modem.",
    "xmodem.",
    "ymodem.",
    "zmodem.",
    "serial.",
    "process.",
    "shell.",
];

/// A setting this import leaves out that the user may miss.
fn unsupported(key: &str, value: &Value) -> bool {
    if MAPPED.contains(&key)
        || IGNORED.contains(&key)
        || IGNORED_PREFIXES
            .iter()
            .any(|prefix| key.starts_with(prefix))
        || credential(key)
        || identity_key(key)
        || !configured(value)
    {
        return false;
    }
    !(key == "session.proxy"
        && value
            .as_str()
            .is_some_and(|proxy| proxy.eq_ignore_ascii_case("none")))
}
