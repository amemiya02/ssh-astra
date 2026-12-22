//! The sync document (ADR 0003): the JSON payload of a Backup and of the Sync
//! target's file. Every Group, Host, Snippet, Trigger, sibling order and
//! portable setting is one item with a stable id.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::portability::{Portability, TRIGGERS_SECTION, TRIGGER_RULES};
use crate::hosts::{self, Group, Host, HostStoreError};
use crate::snippets::{self, Snippet, SnippetStoreError};

pub const DOCUMENT_FORMAT: &str = "sshastra-backup";
/// The sync document version this build writes.
pub const DOCUMENT_VERSION: u32 = 1;

/// Host fields that stay on this computer: never written to a document and
/// never overwritten from one (ADR 0003).
pub const LOCAL_HOST_FIELDS: &[&str] = &[
    "agentAccess",
    "openSshSource",
    "openOnStartup",
    "inTerminalDownloads",
];

/// Every other Host field. A core test fails on a Host key in neither list.
pub const PORTABLE_HOST_FIELDS: &[&str] = &[
    "id",
    "name",
    "tags",
    "icon",
    "detectedOs",
    "color",
    "address",
    "port",
    "user",
    "auth",
    "identitiesOnly",
    "forwardAgent",
    "forwardX11",
    "allowLegacyAlgorithms",
    "proxy",
    "keepaliveSeconds",
    "postLoginCommands",
    "terminalCharset",
    "terminalBackspace",
    "jumpHost",
    "terminalScheme",
    "defaultDirectory",
    "groupId",
    "forwards",
    "bookmarks",
    "durableTerminal",
    "notes",
    "elevatedFiles",
    "portKnock",
    "terminalDirectory",
    "terminalType",
    "environment",
    "terminalDelete",
    "altKey",
    "idleKeepaliveSeconds",
];

/// Every Group field; Groups have no local fields.
pub const PORTABLE_GROUP_FIELDS: &[&str] = &["id", "name", "parentId", "defaults"];

/// The `order` item id of the top level.
pub(crate) const ROOT: &str = "root";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ItemKind {
    Group,
    Host,
    Snippet,
    Trigger,
    Order,
    Setting,
}

impl ItemKind {
    /// Kinds whose changes on both sides are offered as conflicts.
    pub fn is_record(self) -> bool {
        matches!(
            self,
            Self::Group | Self::Host | Self::Snippet | Self::Trigger
        )
    }
}

/// Which item: its kind and id.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemKey {
    pub kind: ItemKind,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub kind: ItemKind,
    pub id: String,
    pub modified_at: u64,
    pub modified_by: String,
    pub value: Value,
}

impl Item {
    pub fn key(&self) -> ItemKey {
        ItemKey {
            kind: self.kind,
            id: self.id.clone(),
        }
    }

    /// The name a person knows a record by (a Host's, Snippet's ...), else its id.
    pub fn display_name(&self) -> String {
        self.value
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
            .unwrap_or(&self.id)
            .to_owned()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tombstone {
    pub kind: ItemKind,
    pub id: String,
    pub deleted_at: u64,
    pub deleted_by: String,
}

/// Who writes a document, and when (milliseconds since the epoch).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stamp {
    pub at: u64,
    pub by: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncDocument {
    pub format: String,
    pub version: u32,
    pub hosts_version: u32,
    pub snippets_version: u32,
    pub written_at: u64,
    pub written_by: String,
    pub items: Vec<Item>,
    #[serde(default)]
    pub tombstones: Vec<Tombstone>,
}

#[derive(Debug, thiserror::Error)]
pub enum DocumentError {
    #[error("not an SSH Astra Backup: {0}")]
    Corrupt(String),
    #[error("made by a newer SSH Astra")]
    NewerVersion,
    #[error(transparent)]
    Hosts(#[from] HostStoreError),
    #[error(transparent)]
    Snippets(#[from] SnippetStoreError),
}

/// What a document holds, read into the stores' own types. Lists are in
/// display order; settings are by item id.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SyncedData {
    pub groups: Vec<Group>,
    pub hosts: Vec<Host>,
    pub snippets: Vec<Snippet>,
    pub triggers: Vec<Value>,
    pub settings: BTreeMap<String, Value>,
}

/// The data a document is made from.
pub struct Snapshot<'a> {
    pub groups: &'a [Group],
    pub hosts: &'a [Host],
    pub snippets: &'a [Snippet],
    /// The settings file's sections; only portable values are taken.
    pub settings: &'a Map<String, Value>,
}

impl SyncDocument {
    /// A document holding `data`, every item stamped with `stamp`.
    pub fn build(data: Snapshot<'_>, stamp: &Stamp) -> Self {
        let mut items = Vec::new();
        let mut push = |kind, id: String, value| {
            items.push(Item {
                kind,
                id,
                modified_at: stamp.at,
                modified_by: stamp.by.clone(),
                value,
            })
        };
        let mut orders: Vec<(String, Vec<Value>)> = Vec::new();
        let mut order = |list: String, id: String| match orders.iter_mut().find(|(l, _)| *l == list)
        {
            Some((_, ids)) => ids.push(id.into()),
            None => orders.push((list, vec![id.into()])),
        };
        for group in data.groups {
            order(
                group_order(group.parent_id.as_ref().map(ToString::to_string)),
                group.id.to_string(),
            );
            push(ItemKind::Group, group.id.to_string(), to_value(group));
        }
        for host in data.hosts {
            order(
                host_order(host.group_id.as_ref().map(ToString::to_string)),
                host.id.to_string(),
            );
            push(ItemKind::Host, host.id.to_string(), host_value(host));
        }
        for snippet in data.snippets {
            order(SNIPPET_ORDER.into(), snippet.id.to_string());
            push(ItemKind::Snippet, snippet.id.to_string(), to_value(snippet));
        }
        let rules = data
            .settings
            .get(TRIGGERS_SECTION)
            .and_then(|section| section.get(TRIGGER_RULES))
            .and_then(Value::as_array);
        for rule in rules.into_iter().flatten() {
            if let Some(id) = rule.get("id").and_then(Value::as_str) {
                order(TRIGGER_ORDER.into(), id.to_owned());
                push(ItemKind::Trigger, id.to_owned(), rule.clone());
            }
        }
        for (id, value) in Portability::table().setting_items(data.settings) {
            push(ItemKind::Setting, id, value);
        }
        for (id, ids) in orders {
            push(ItemKind::Order, id, Value::Array(ids));
        }
        Self {
            format: DOCUMENT_FORMAT.into(),
            version: DOCUMENT_VERSION,
            hosts_version: hosts::CURRENT_VERSION,
            snippets_version: snippets::CURRENT_VERSION,
            written_at: stamp.at,
            written_by: stamp.by.clone(),
            items,
            tombstones: Vec::new(),
        }
    }

    /// Reads a decrypted payload. A document from a newer app is refused.
    pub fn from_json(bytes: &[u8]) -> Result<Self, DocumentError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Versions {
            format: Option<String>,
            version: Option<u32>,
            hosts_version: Option<u32>,
            snippets_version: Option<u32>,
        }
        let corrupt = |e: serde_json::Error| DocumentError::Corrupt(e.to_string());
        let versions: Versions = serde_json::from_slice(bytes).map_err(corrupt)?;
        if versions.format.as_deref() != Some(DOCUMENT_FORMAT) {
            return Err(DocumentError::Corrupt("unknown format".into()));
        }
        if versions.version.unwrap_or(0) > DOCUMENT_VERSION
            || versions.hosts_version.unwrap_or(0) > hosts::CURRENT_VERSION
            || versions.snippets_version.unwrap_or(0) > snippets::CURRENT_VERSION
        {
            return Err(DocumentError::NewerVersion);
        }
        serde_json::from_slice(bytes).map_err(corrupt)
    }

    pub fn to_json(&self) -> Vec<u8> {
        serde_json::to_vec(self).expect("a sync document always serializes")
    }

    pub fn item(&self, key: &ItemKey) -> Option<&Item> {
        self.items
            .iter()
            .find(|item| item.kind == key.kind && item.id == key.id)
    }

    /// The document's data in the stores' types, at their current versions.
    pub fn data(&self) -> Result<SyncedData, DocumentError> {
        let positions = self.positions();
        let of = |kind: ItemKind| {
            let mut items: Vec<&Item> = self.items.iter().filter(|i| i.kind == kind).collect();
            items.sort_by_key(|item| {
                positions
                    .get(&(kind, item.id.as_str()))
                    .copied()
                    .unwrap_or(usize::MAX)
            });
            items
                .into_iter()
                .map(|item| item.value.clone())
                .collect::<Vec<_>>()
        };
        let (groups, hosts) =
            hosts::decode_synced(self.hosts_version, of(ItemKind::Group), of(ItemKind::Host))?;
        let position = |kind: ItemKind, id: String| {
            positions
                .get(&(kind, id.as_str()))
                .copied()
                .unwrap_or(usize::MAX)
        };
        let groups = tree_order(groups, |g| position(ItemKind::Group, g.id.to_string()));
        let group_at: HashMap<String, usize> = groups
            .iter()
            .enumerate()
            .map(|(at, group)| (group.id.to_string(), at + 1))
            .collect();
        let mut hosts = hosts;
        hosts.sort_by_cached_key(|host| {
            let group = host
                .group_id
                .as_ref()
                .map_or(Some(0), |g| group_at.get(&g.to_string()).copied());
            (
                group.unwrap_or(usize::MAX),
                position(ItemKind::Host, host.id.to_string()),
            )
        });
        let snippets = snippets::decode_synced(self.snippets_version, of(ItemKind::Snippet))?;
        let settings = self
            .items
            .iter()
            .filter(|item| item.kind == ItemKind::Setting)
            .map(|item| (item.id.clone(), item.value.clone()))
            .collect();
        Ok(SyncedData {
            groups,
            hosts,
            snippets,
            triggers: of(ItemKind::Trigger),
            settings,
        })
    }

    /// The same document with its Group, Host and Snippet values in the
    /// current store schemas, so that documents written by different app
    /// versions merge value for value.
    pub fn at_current_versions(self) -> Result<Self, DocumentError> {
        let hosts_current = self.hosts_version == hosts::CURRENT_VERSION;
        let snippets_current = self.snippets_version == snippets::CURRENT_VERSION;
        if hosts_current && snippets_current {
            return Ok(self);
        }
        let values = |kind: ItemKind| -> Vec<Value> {
            self.items
                .iter()
                .filter(|item| item.kind == kind)
                .map(|item| item.value.clone())
                .collect()
        };
        let mut upgraded: HashMap<(ItemKind, String), Value> = HashMap::new();
        if !hosts_current {
            let (groups, hosts) = hosts::decode_synced(
                self.hosts_version,
                values(ItemKind::Group),
                values(ItemKind::Host),
            )?;
            for group in groups {
                upgraded.insert((ItemKind::Group, group.id.to_string()), to_value(&group));
            }
            for host in hosts {
                upgraded.insert((ItemKind::Host, host.id.to_string()), host_value(&host));
            }
        }
        if !snippets_current {
            for snippet in
                snippets::decode_synced(self.snippets_version, values(ItemKind::Snippet))?
            {
                upgraded.insert(
                    (ItemKind::Snippet, snippet.id.to_string()),
                    to_value(&snippet),
                );
            }
        }
        let mut document = self;
        for item in &mut document.items {
            if let Some(value) = upgraded.remove(&(item.kind, item.id.clone())) {
                item.value = value;
            }
        }
        document.hosts_version = hosts::CURRENT_VERSION;
        document.snippets_version = snippets::CURRENT_VERSION;
        Ok(document)
    }

    /// Whether both hold the same items with the same values, whoever
    /// stamped them.
    pub fn same_items(&self, other: &Self) -> bool {
        self.differing_items(other).is_empty()
    }

    /// Whether both hold the same tombstones.
    pub fn same_tombstones(&self, other: &Self) -> bool {
        let keys = |document: &Self| -> HashSet<(ItemKind, String)> {
            document
                .tombstones
                .iter()
                .map(|t| (t.kind, t.id.clone()))
                .collect()
        };
        keys(self) == keys(other)
    }

    /// The stores whose data differs between the two documents.
    pub fn changed_stores(&self, other: &Self) -> BTreeSet<Store> {
        self.differing_items(other)
            .iter()
            .filter_map(Store::of)
            .collect()
    }

    fn differing_items(&self, other: &Self) -> Vec<ItemKey> {
        let values = |document: &Self| -> HashMap<ItemKey, Value> {
            document
                .items
                .iter()
                .map(|item| (item.key(), item.value.clone()))
                .collect()
        };
        let (mine, theirs) = (values(self), values(other));
        let keys: BTreeSet<&ItemKey> = mine.keys().chain(theirs.keys()).collect();
        keys.into_iter()
            .filter(|key| mine.get(*key) != theirs.get(*key))
            .cloned()
            .collect()
    }

    /// Each record's position among its siblings, from the `order` items.
    fn positions(&self) -> HashMap<(ItemKind, &str), usize> {
        let mut positions = HashMap::new();
        for item in self.items.iter().filter(|i| i.kind == ItemKind::Order) {
            let Some(kind) = order_kind(&item.id) else {
                continue;
            };
            for (at, id) in item.value.as_array().into_iter().flatten().enumerate() {
                if let Some(id) = id.as_str() {
                    positions.entry((kind, id)).or_insert(at);
                }
            }
        }
        positions
    }
}

/// Groups parents first, each Group's children right after it in their
/// sibling order; any not reachable from the top level last.
fn tree_order(groups: Vec<Group>, position: impl Fn(&Group) -> usize) -> Vec<Group> {
    let mut sorted: Vec<Group> = Vec::with_capacity(groups.len());
    let mut remaining = groups;
    remaining.sort_by_cached_key(|g| position(g));
    fn visit(parent: Option<&hosts::GroupId>, remaining: &mut Vec<Group>, sorted: &mut Vec<Group>) {
        let children: Vec<Group> = {
            let (children, rest): (Vec<Group>, Vec<Group>) = std::mem::take(remaining)
                .into_iter()
                .partition(|g| g.parent_id.as_ref() == parent);
            *remaining = rest;
            children
        };
        for child in children {
            let id = child.id.clone();
            sorted.push(child);
            visit(Some(&id), remaining, sorted);
        }
    }
    visit(None, &mut remaining, &mut sorted);
    sorted.extend(remaining);
    sorted
}

/// The store on this computer that keeps an item.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Store {
    /// Groups and Hosts (the HostStore).
    Hosts,
    Snippets,
    /// Triggers and portable settings (the SettingsStore).
    Settings,
}

impl Store {
    fn of(key: &ItemKey) -> Option<Self> {
        let kind = match key.kind {
            ItemKind::Order => order_kind(&key.id)?,
            kind => kind,
        };
        Some(match kind {
            ItemKind::Group | ItemKind::Host => Self::Hosts,
            ItemKind::Snippet => Self::Snippets,
            ItemKind::Trigger | ItemKind::Setting | ItemKind::Order => Self::Settings,
        })
    }
}

pub(crate) const SNIPPET_ORDER: &str = "snippets";
pub(crate) const TRIGGER_ORDER: &str = "triggers";

pub(crate) fn group_order(parent: Option<String>) -> String {
    format!("groups:{}", parent.as_deref().unwrap_or(ROOT))
}

pub(crate) fn host_order(group: Option<String>) -> String {
    format!("hosts:{}", group.as_deref().unwrap_or(ROOT))
}

/// The kind of record an `order` item lists.
pub(crate) fn order_kind(id: &str) -> Option<ItemKind> {
    match id.split_once(':').map_or(id, |(prefix, _)| prefix) {
        "groups" => Some(ItemKind::Group),
        "hosts" => Some(ItemKind::Host),
        SNIPPET_ORDER => Some(ItemKind::Snippet),
        TRIGGER_ORDER => Some(ItemKind::Trigger),
        _ => None,
    }
}

fn to_value(value: &impl Serialize) -> Value {
    serde_json::to_value(value).expect("stored records always serialize")
}

/// A Host as a document holds it: without its local fields.
fn host_value(host: &Host) -> Value {
    let mut value = to_value(host);
    if let Some(fields) = value.as_object_mut() {
        for field in LOCAL_HOST_FIELDS {
            fields.remove(*field);
        }
    }
    value
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use serde_json::json;

    use super::*;
    use crate::agent::AgentPermission;
    use crate::forward::{ForwardId, ForwardKind, PortForward};
    use crate::hosts::{
        AltKey, Bookmark, DetectedOs, EnvironmentVariable, GroupDefaults, GroupId, HostAuth,
        HostColor, HostIcon, HostId, HostTerminalOptions, InTerminalDownloads, TerminalDirectory,
    };
    use crate::proxy::HostProxy;
    use crate::terminal::{TerminalBackspace, TerminalCharset, TerminalDelete};

    /// Every field set, so that every key serializes. A new Host field breaks
    /// this literal; add it here and to one of the two lists.
    fn populated_host() -> Host {
        Host {
            id: HostId::from("h".to_owned()),
            name: "web".into(),
            tags: vec!["prod".into()],
            icon: Some(HostIcon::Server),
            detected_os: Some(DetectedOs::Debian),
            color: Some(HostColor::Red),
            address: "10.0.0.1".into(),
            port: 22,
            user: "me".into(),
            auth: HostAuth::Password,
            identities_only: true,
            forward_agent: true,
            forward_x11: true,
            allow_legacy_algorithms: true,
            open_on_startup: true,
            agent_access: AgentPermission::Approval,
            proxy: HostProxy::Direct,
            keepalive_seconds: Some(10),
            post_login_commands: vec![crate::terminal::LoginCommand {
                command: "ls".into(),
                delay_ms: 500,
                wait_for: Some("$ ".into()),
            }],
            terminal_charset: Some(TerminalCharset::Gbk),
            terminal_backspace: Some(TerminalBackspace::CtrlH),
            jump_host: Some(HostId::from("j".to_owned())),
            terminal_scheme: Some("ember".into()),
            default_directory: Some("/srv".into()),
            group_id: Some(GroupId::from("g".to_owned())),
            forwards: vec![PortForward {
                id: ForwardId::from("f".to_owned()),
                label: String::new(),
                auto_start: false,
                on_demand: false,
                kind: ForwardKind::Dynamic {
                    bind_address: "127.0.0.1".into(),
                    bind_port: 1080,
                },
            }],
            bookmarks: vec![Bookmark {
                path: "/".into(),
                name: None,
            }],
            open_ssh_source: Some(
                serde_json::from_value(json!({
                    "alias": "web",
                    "previous": {
                        "name": "web", "address": "10.0.0.1", "port": 22, "user": "me",
                        "identityFile": null, "identitiesOnly": false, "forwardAgent": false,
                        "keepaliveSeconds": null, "jumpHost": null, "proxyCommand": null,
                        "forwards": [], "groupPath": []
                    },
                    "forwardIds": []
                }))
                .unwrap(),
            ),
            durable_terminal: true,
            in_terminal_downloads: InTerminalDownloads::Accept,
            notes: "Rack 4".into(),
            elevated_files: true,
            port_knock: Some(crate::hosts::PortKnock {
                ports: vec![crate::hosts::KnockPort {
                    port: 7000,
                    protocol: crate::hosts::KnockProtocol::Udp,
                }],
                delay_ms: 100,
            }),
            terminal: HostTerminalOptions {
                terminal_directory: Some(TerminalDirectory::FilePanel),
                terminal_type: Some("vt100".into()),
                environment: vec![EnvironmentVariable {
                    name: "LANG".into(),
                    value: "C".into(),
                }],
                terminal_delete: Some(TerminalDelete::Del),
                alt_key: Some(AltKey::Meta),
                idle_keepalive_seconds: Some(120),
            },
        }
    }

    fn keys(value: Value) -> BTreeSet<String> {
        value.as_object().unwrap().keys().cloned().collect()
    }

    #[test]
    fn every_host_field_is_classified_portable_or_local() {
        let all = keys(serde_json::to_value(populated_host()).unwrap());
        let classified: BTreeSet<String> = PORTABLE_HOST_FIELDS
            .iter()
            .chain(LOCAL_HOST_FIELDS)
            .map(|f| (*f).to_owned())
            .collect();
        assert_eq!(
            all, classified,
            "classify new Host fields as portable or local"
        );
    }

    #[test]
    fn every_group_field_is_classified() {
        let group = Group {
            id: GroupId::from("g".to_owned()),
            name: "Work".into(),
            parent_id: Some(GroupId::from("p".to_owned())),
            defaults: GroupDefaults {
                user: Some("deploy".into()),
                ..GroupDefaults::default()
            },
        };
        let expected: BTreeSet<String> = PORTABLE_GROUP_FIELDS
            .iter()
            .map(|f| (*f).to_owned())
            .collect();
        assert_eq!(keys(serde_json::to_value(group).unwrap()), expected);
    }

    #[test]
    fn an_older_document_is_read_into_the_current_schema() {
        let mut host = populated_host();
        host.jump_host = None;
        host.group_id = None;
        let stamp = Stamp {
            at: 1,
            by: "Laptop".into(),
        };
        let mut document = SyncDocument::build(
            Snapshot {
                groups: &[],
                hosts: &[host],
                snippets: &[],
                settings: &Map::new(),
            },
            &stamp,
        );
        // Version 9 had no command after login: a value there was never set
        // up to run.
        document.hosts_version = 9;
        let upgraded = document.at_current_versions().unwrap();
        assert_eq!(upgraded.hosts_version, hosts::CURRENT_VERSION);
        let value = &upgraded
            .items
            .iter()
            .find(|item| item.kind == ItemKind::Host)
            .unwrap()
            .value;
        assert_eq!(value["postLoginCommands"], Value::Null);
        assert_eq!(value["name"], json!("web"));
    }

    #[test]
    fn a_version_29_document_reads_its_login_command_as_the_first_of_the_list() {
        let mut host = populated_host();
        host.jump_host = None;
        host.group_id = None;
        let stamp = Stamp {
            at: 1,
            by: "Laptop".into(),
        };
        let mut document = SyncDocument::build(
            Snapshot {
                groups: &[],
                hosts: &[host],
                snippets: &[],
                settings: &Map::new(),
            },
            &stamp,
        );
        document.hosts_version = 29;
        for item in &mut document.items {
            if item.kind == ItemKind::Host {
                let host = item.value.as_object_mut().unwrap();
                host.remove("postLoginCommands");
                host.insert("postLoginCommand".into(), json!("tmux attach"));
            }
        }
        let upgraded = document.at_current_versions().unwrap();
        let value = &upgraded
            .items
            .iter()
            .find(|item| item.kind == ItemKind::Host)
            .unwrap()
            .value;
        assert_eq!(
            value["postLoginCommands"],
            json!([{ "command": "tmux attach" }])
        );
        assert_eq!(value.get("postLoginCommand"), None);
    }

    #[test]
    fn a_host_in_a_document_has_only_portable_fields() {
        let value = host_value(&populated_host());
        let expected: BTreeSet<String> = PORTABLE_HOST_FIELDS
            .iter()
            .map(|f| (*f).to_owned())
            .collect();
        assert_eq!(keys(value), expected);
    }
}
