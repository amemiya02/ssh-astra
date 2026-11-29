use std::collections::{BTreeSet, HashMap};
use std::path::Path;

use serde_json::{Map, Value};

use super::{
    decode_text, relative_session_path, ssh_address, valid_label, ConfigHost, ImportIssue,
    ImportProblem, ParsedConfig,
};

/// The end of a FinalShell connection file's name (`<id>_connect_config.json`).
pub(super) const FINALSHELL_CONNECTION_SUFFIX: &str = "_connect_config.json";

/// The file in which FinalShell describes folders (`id`, `name`, `parent_id`).
pub(super) const FINALSHELL_FOLDER_FILE: &str = "folder.json";

/// `conection_type` (sic) of an SSH connection.
const SSH: u64 = 100;

/// Parses the connection files of a FinalShell `conn` folder supplied as
/// (relative path, contents). A connection's Groups are its `parent_id`
/// folder and that folder's parents, as the `folder.json` files describe
/// them; without such a folder, the subfolders the file sits in. The
/// selected folder itself contributes no Group. A connection without a saved
/// username uses the supplied local username. Saved passwords are never read;
/// the connection reports them as omitted.
pub fn parse_finalshell<'a>(
    files: impl IntoIterator<Item = (&'a Path, &'a [u8])>,
    local_user: &str,
) -> ParsedConfig {
    let mut folders = HashMap::new();
    let mut connections = Vec::new();
    for (path, bytes) in files {
        let folder_file = path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case(FINALSHELL_FOLDER_FILE));
        if folder_file {
            read_folders(bytes, &mut folders);
        } else {
            connections.push((path, bytes));
        }
    }

    let mut parsed = ParsedConfig::default();
    for (path, bytes) in connections {
        let Some(parts) = relative_session_path(path, "json") else {
            parsed
                .issues
                .push(issue("", true, ImportProblem::FinalshellFile));
            continue;
        };
        let (file, directories) = parts.split_last().expect("a session path has a filename");
        let Some(settings) = settings(bytes) else {
            parsed
                .issues
                .push(issue(&parts.join("/"), true, ImportProblem::FinalshellFile));
            continue;
        };
        let entry = text(&settings, "name")
            .or_else(|| text(&settings, "host"))
            .filter(|name| valid_label(name))
            .map_or_else(|| (*file).to_owned(), str::to_owned);
        match parse_connection(&settings, directories, &folders, local_user) {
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

/// The text is a FinalShell connection file: an object naming its
/// connection type and host.
pub(super) fn looks_like_connection(text: &str) -> bool {
    serde_json::from_str::<Map<String, Value>>(text).is_ok_and(|settings| {
        settings.contains_key("conection_type") && settings.contains_key("host")
    })
}

fn settings(bytes: &[u8]) -> Option<Map<String, Value>> {
    serde_json::from_str(&decode_text(bytes)?).ok()
}

struct Folder {
    name: String,
    parent: Option<String>,
}

/// Adds the folders of a `folder.json`: one folder, or a list of them.
/// Anything else in it is left alone; a connection then falls back to the
/// folders on disk.
fn read_folders(bytes: &[u8], folders: &mut HashMap<String, Folder>) {
    let Some(value) = decode_text(bytes).and_then(|text| serde_json::from_str(&text).ok()) else {
        return;
    };
    let list = match value {
        Value::Array(list) => list,
        value => vec![value],
    };
    for folder in list {
        let Value::Object(settings) = folder else {
            continue;
        };
        let (Some(id), Some(name)) = (text(&settings, "id"), text(&settings, "name")) else {
            continue;
        };
        folders.insert(
            id.to_owned(),
            Folder {
                name: name.to_owned(),
                parent: text(&settings, "parent_id").map(str::to_owned),
            },
        );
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

fn parse_connection(
    settings: &Map<String, Value>,
    directories: &[&str],
    folders: &HashMap<String, Folder>,
    local_user: &str,
) -> Result<(ConfigHost, Vec<ImportProblem>), ImportProblem> {
    let kind = match settings.get("conection_type") {
        Some(Value::Number(number)) => number.as_u64(),
        Some(Value::String(text)) => text.trim().parse().ok(),
        _ => None,
    };
    match kind {
        Some(SSH) => {}
        Some(_) => return Err(ImportProblem::FinalshellUnsupportedSession),
        None => return Err(ImportProblem::FinalshellSession),
    }
    let address = text(settings, "host")
        .and_then(ssh_address)
        .ok_or(ImportProblem::FinalshellSession)?;
    let name = text(settings, "name").unwrap_or(address);
    if !valid_label(name) {
        return Err(ImportProblem::FinalshellSession);
    }
    let user = text(settings, "user_name");
    if user.is_some_and(|user| !valid_label(user) || user.contains([':', '/'])) {
        return Err(ImportProblem::FinalshellSession);
    }
    let port = port(settings.get("port"))?;
    let group_path = group_path(text(settings, "parent_id"), directories, folders)?;

    let mut problems = Vec::new();
    if settings
        .iter()
        .any(|(key, value)| credential(key) && value.as_str().is_some_and(|text| !text.is_empty()))
    {
        problems.push(ImportProblem::FinalshellCredentials);
    }
    if user.is_none() {
        problems.push(ImportProblem::FinalshellDefaultUser);
    }
    // FinalShell keeps private keys in its own store; the file names one by id.
    if settings.get("secret_key_id").is_some_and(configured) {
        problems.push(ImportProblem::FinalshellKeyPath);
    }
    let unsupported: BTreeSet<_> = settings
        .iter()
        .filter(|(key, value)| valid_label(key) && unsupported(key, value))
        .map(|(key, _)| key.as_str())
        .collect();
    if !unsupported.is_empty() {
        problems.push(ImportProblem::FinalshellUnsupportedSettings {
            settings: unsupported.into_iter().collect::<Vec<_>>().join(", "),
        });
    }

    let host = ConfigHost {
        name: name.to_owned(),
        address: address.to_owned(),
        port,
        user: user.unwrap_or(local_user).to_owned(),
        identity_file: None,
        identities_only: false,
        forward_agent: false,
        keepalive_seconds: None,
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
        .ok_or(ImportProblem::FinalshellInvalidPort)
}

/// The folders from the top down to `parent`, else the folders on disk.
fn group_path(
    parent: Option<&str>,
    directories: &[&str],
    folders: &HashMap<String, Folder>,
) -> Result<Vec<String>, ImportProblem> {
    let mut path = Vec::new();
    let mut seen = BTreeSet::new();
    let mut next = parent;
    while let Some(folder) = next.and_then(|id| Some((id, folders.get(id)?))) {
        if !seen.insert(folder.0) || !valid_label(&folder.1.name) {
            return Err(ImportProblem::FinalshellInvalidGroup);
        }
        path.push(folder.1.name.clone());
        next = folder.1.parent.as_deref();
    }
    if path.is_empty() {
        return Ok(directories
            .iter()
            .map(|part| part.trim().to_owned())
            .collect());
    }
    path.reverse();
    Ok(path)
}

/// A value that sets something: not empty, `null`, `false` or `0`.
fn configured(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.trim().is_empty(),
        Value::Array(list) => !list.is_empty(),
        Value::Object(map) => !map.is_empty(),
        Value::Bool(true) => true,
    }
}

/// A setting that holds a saved login or names one.
fn credential(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    ["password", "passphrase", "token", "credential"]
        .iter()
        .any(|word| key.contains(word))
}

/// Settings read into the Host or reported on their own.
const MAPPED: &[&str] = &[
    "name",
    "host",
    "port",
    "user_name",
    "conection_type",
    "parent_id",
    "secret_key_id",
];

/// Settings that mean nothing for a saved Host here: FinalShell's own
/// bookkeeping, how it draws its terminal, and which auth method it tries
/// first (all of them are tried here).
const IGNORED: &[&str] = &[
    "id",
    "delete_time",
    "custom_size",
    "authentication_type",
    "exec_channel_enable",
    "terminal_encoding",
    "backspace_key_sequence",
    "delete_key_sequence",
];

const IGNORED_PREFIXES: &[&str] = &["terminal_", "rdp_"];

/// A setting this import leaves out that the user may miss.
fn unsupported(key: &str, value: &Value) -> bool {
    !(MAPPED.contains(&key)
        || IGNORED.contains(&key)
        || IGNORED_PREFIXES
            .iter()
            .any(|prefix| key.starts_with(prefix))
        || credential(key)
        || !configured(value))
}
