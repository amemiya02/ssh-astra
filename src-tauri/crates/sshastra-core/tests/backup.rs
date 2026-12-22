//! Backups (ADR 0003): the data in the stores' files survives export and
//! restore on another computer, local data stays where it is, and a restore
//! previews what it changes.

use std::collections::HashSet;
use std::path::Path;

use serde_json::{json, Value};
use sshastra_core::agent::AgentPermission;
use sshastra_core::forward::{ForwardDraft, ForwardKind};
use sshastra_core::hosts::{HostAuth, HostDraft, HostStore, InTerminalDownloads};
use sshastra_core::settings::SettingsStore;
use sshastra_core::snippets::{SnippetDraft, SnippetStep, SnippetStore};
use sshastra_core::sync::container;
use sshastra_core::sync::restore::{self, NameClash, RestoreChoices, RestoreMode};
use sshastra_core::sync::{
    DocumentError, ItemKey, ItemKind, Portability, Snapshot, Stamp, SyncDocument,
};
use tempfile::TempDir;

const PASSPHRASE: &str = "a long enough passphrase";

fn draft(name: &str) -> HostDraft {
    HostDraft {
        name: name.into(),
        tags: vec!["prod".into()],
        icon: None,
        color: None,
        address: "10.0.0.5".into(),
        port: 2222,
        user: "deploy".into(),
        auth: HostAuth::Key {
            identity_file: "~/.ssh/id_ed25519".into(),
        },
        jump_host: None,
        terminal_scheme: Some("ember".into()),
        identities_only: true,
        forward_agent: false,
        forward_x11: false,
        allow_legacy_algorithms: false,
        open_on_startup: false,
        agent_access: Default::default(),
        proxy: Default::default(),
        keepalive_seconds: Some(15),
        post_login_commands: vec![sshastra_core::terminal::LoginCommand {
            command: "tmux attach".into(),
            delay_ms: 0,
            wait_for: None,
        }],
        terminal_charset: None,
        terminal_backspace: None,
        default_directory: Some("/srv".into()),
        durable_terminal: true,
        in_terminal_downloads: Default::default(),
        notes: String::new(),
        elevated_files: false,
        port_knock: None,
        terminal: Default::default(),
    }
}

fn snippet(name: &str) -> SnippetDraft {
    SnippetDraft {
        name: name.into(),
        command: "df -h".into(),
        group: Some("Ops".into()),
        host_ids: Vec::new(),
        send_enter: true,
        steps: Vec::new(),
    }
}

/// One computer's stores in a temporary config directory.
struct Computer {
    _dir: TempDir,
    hosts: HostStore,
    snippets: SnippetStore,
    settings: SettingsStore,
}

impl Computer {
    fn new() -> Self {
        let dir = TempDir::new().unwrap();
        let open = |name: &str| dir.path().join(name);
        Self {
            hosts: HostStore::open(open("hosts.json")).unwrap(),
            snippets: SnippetStore::open(open("snippets.json")).unwrap(),
            settings: SettingsStore::open(open("settings.json")).unwrap(),
            _dir: dir,
        }
    }

    fn reopen(&self, dir: &Path) -> (HostStore, SnippetStore, SettingsStore) {
        (
            HostStore::open(dir.join("hosts.json")).unwrap(),
            SnippetStore::open(dir.join("snippets.json")).unwrap(),
            SettingsStore::open(dir.join("settings.json")).unwrap(),
        )
    }

    fn document(&self) -> SyncDocument {
        SyncDocument::build(
            Snapshot {
                groups: self.hosts.groups(),
                hosts: self.hosts.list(),
                snippets: self.snippets.list(),
                settings: self.settings.sections(),
            },
            &Stamp {
                at: 1_764_300_000_000,
                by: "Studio Mac".into(),
            },
        )
    }

    fn export(&self) -> Vec<u8> {
        container::seal(PASSPHRASE, &self.document().to_json()).unwrap()
    }

    /// Restores `file` the way the app does: decrypt, plan, then write each store once.
    fn restore(&mut self, file: &[u8], mode: RestoreMode, choices: &RestoreChoices) {
        let backup = SyncDocument::from_json(&container::open(PASSPHRASE, file).unwrap()).unwrap();
        let result = restore::restore(&self.document(), &backup, mode, choices);
        let data = result.data().unwrap();
        self.hosts.replace_synced(data.groups, data.hosts).unwrap();
        self.snippets.replace_synced(data.snippets).unwrap();
        let sections = Portability::table().sections_to_write(
            self.settings.sections(),
            &data.settings,
            &data.triggers,
        );
        for (section, value) in sections {
            self.settings.set(&section, value).unwrap();
        }
    }
}

fn merge_keeping_here() -> RestoreChoices {
    RestoreChoices {
        clash: NameClash::Skip,
        take_backup: HashSet::new(),
    }
}

/// A computer with nested Groups, Hosts behind a Jump host with Tags,
/// Bookmarks and Port forwards, Snippets, Triggers and settings.
fn studio() -> Computer {
    let mut computer = Computer::new();
    let hosts = &mut computer.hosts;
    let work = hosts.create_group("Work", None).unwrap();
    let eu = hosts.create_group("EU", Some(work.id.clone())).unwrap();
    hosts.create_group("Home", None).unwrap();
    let bastion = hosts.upsert(None, draft("bastion")).unwrap();
    let web = hosts
        .upsert(
            None,
            HostDraft {
                jump_host: Some(bastion.id.clone()),
                open_on_startup: true,
                agent_access: AgentPermission::Approval,
                in_terminal_downloads: InTerminalDownloads::Accept,
                ..draft("web")
            },
        )
        .unwrap();
    hosts.upsert(None, draft("db")).unwrap();
    hosts.move_host(&web.id, Some(eu.id.clone()), 0).unwrap();
    hosts.add_bookmark(&web.id, "/var/log").unwrap();
    hosts
        .save_forward(
            &web.id,
            None,
            ForwardDraft {
                label: "postgres".into(),
                auto_start: true,
                on_demand: false,
                kind: ForwardKind::Local {
                    bind_address: "127.0.0.1".into(),
                    bind_port: 5432,
                    remote_host: "localhost".into(),
                    remote_port: 5432,
                },
            },
        )
        .unwrap();
    let snippets = &mut computer.snippets;
    snippets.upsert(None, snippet("disk")).unwrap();
    snippets
        .upsert(
            None,
            SnippetDraft {
                host_ids: vec![web.id.clone()],
                steps: vec![
                    SnippetStep::Text {
                        text: "sudo -v".into(),
                        enter: true,
                    },
                    SnippetStep::WaitCommand {
                        timeout_seconds: 30,
                    },
                ],
                ..snippet("deploy")
            },
        )
        .unwrap();
    let settings = &mut computer.settings;
    settings
        .set(
            "terminal",
            json!({ "fontSize": 15, "cursorStyle": "bar", "localShell": "zsh", "logDirectory": "/Users/me/logs" }),
        )
        .unwrap();
    settings
        .set("appearance", json!({ "theme": "dark", "zoom": 110 }))
        .unwrap();
    settings.set("homeLayout", json!("list")).unwrap();
    settings
        .set(
            "triggers",
            json!({ "rules": [
                { "id": "t1", "name": "Errors", "pattern": "ERROR", "enabled": true },
                { "id": "t2", "name": "Done", "pattern": "done", "enabled": false }
            ] }),
        )
        .unwrap();
    settings
        .set("layout", json!({ "sidebarWidth": 300 }))
        .unwrap();
    settings
        .set("recentHosts", json!({ "ids": ["x"] }))
        .unwrap();
    computer
}

fn names(computer: &Computer) -> Vec<String> {
    computer
        .hosts
        .list()
        .iter()
        .map(|h| h.name.clone())
        .collect()
}

#[test]
fn a_backup_restored_on_another_computer_holds_the_same_data() {
    let studio = studio();
    let file = studio.export();

    let mut laptop = Computer::new();
    laptop.restore(&file, RestoreMode::Replace, &merge_keeping_here());

    // Ids, Groups, sibling order, Jump hosts, Tags, Bookmarks and Port forwards.
    assert_eq!(laptop.hosts.groups(), studio.hosts.groups());
    let portable = |hosts: &HostStore| {
        hosts
            .list()
            .iter()
            .map(|host| {
                let mut host = host.clone();
                host.open_on_startup = false;
                host.agent_access = AgentPermission::Off;
                host.in_terminal_downloads = InTerminalDownloads::Ask;
                host
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(portable(&laptop.hosts), portable(&studio.hosts));
    assert_eq!(laptop.snippets.list(), studio.snippets.list());
    let settings = laptop.settings.sections();
    assert_eq!(
        settings["terminal"],
        json!({ "fontSize": 15, "cursorStyle": "bar" })
    );
    assert_eq!(settings["appearance"], json!({ "theme": "dark" }));
    assert_eq!(settings["homeLayout"], json!("list"));
    assert_eq!(
        settings["triggers"],
        studio.settings.sections()["triggers"],
        "Triggers keep their ids and order"
    );
    assert!(!settings.contains_key("layout"));
    assert!(!settings.contains_key("recentHosts"));

    // What was written is what a restart reads.
    let (hosts, snippets, settings) = laptop.reopen(laptop._dir.path());
    assert_eq!(hosts.list(), laptop.hosts.list());
    assert_eq!(snippets.list(), laptop.snippets.list());
    assert_eq!(settings.sections(), laptop.settings.sections());
}

#[test]
fn local_host_fields_and_local_settings_never_leave_the_computer() {
    let studio = studio();
    let text = String::from_utf8(studio.document().to_json()).unwrap();
    for local in [
        "agentAccess",
        "openOnStartup",
        "inTerminalDownloads",
        "openSshSource",
        "sidebarWidth",
        "recentHosts",
        "/Users/me/logs",
        "localShell",
        "zoom",
    ] {
        assert!(!text.contains(local), "{local} is in the Backup");
    }
}

#[test]
fn restoring_keeps_this_computers_local_fields_and_settings() {
    let studio = studio();
    let file = studio.export();
    // The same data on a computer where `web` has its own local choices.
    let mut laptop = Computer::new();
    laptop.restore(&file, RestoreMode::Replace, &merge_keeping_here());
    let web = laptop
        .hosts
        .list()
        .iter()
        .find(|h| h.name == "web")
        .unwrap()
        .clone();
    assert!(
        !web.open_on_startup,
        "a Host from elsewhere starts with local defaults"
    );
    assert_eq!(web.agent_access, AgentPermission::Off);
    let mut local = HostDraft {
        jump_host: web.jump_host.clone(),
        open_on_startup: true,
        agent_access: AgentPermission::Read,
        in_terminal_downloads: InTerminalDownloads::Decline,
        ..draft("web")
    };
    local.tags = web.tags.clone();
    laptop.hosts.upsert(Some(web.id.clone()), local).unwrap();
    laptop
        .settings
        .set("terminal", json!({ "fontSize": 11, "localShell": "fish" }))
        .unwrap();
    laptop
        .settings
        .set("layout", json!({ "sidebarWidth": 200 }))
        .unwrap();

    laptop.restore(&file, RestoreMode::Replace, &merge_keeping_here());

    let web = laptop
        .hosts
        .list()
        .iter()
        .find(|h| h.name == "web")
        .unwrap();
    assert!(web.open_on_startup);
    assert_eq!(web.agent_access, AgentPermission::Read);
    assert_eq!(web.in_terminal_downloads, InTerminalDownloads::Decline);
    let settings = laptop.settings.sections();
    assert_eq!(
        settings["terminal"],
        json!({ "fontSize": 15, "cursorStyle": "bar", "localShell": "fish" })
    );
    assert_eq!(settings["layout"], json!({ "sidebarWidth": 200 }));
}

#[test]
fn replace_previews_and_removes_what_the_backup_does_not_have() {
    let studio = studio();
    let file = studio.export();
    let mut laptop = Computer::new();
    laptop.restore(&file, RestoreMode::Replace, &merge_keeping_here());
    let extra = laptop.hosts.upsert(None, draft("extra")).unwrap();
    laptop.snippets.upsert(None, snippet("mine")).unwrap();
    let db = laptop
        .hosts
        .list()
        .iter()
        .find(|h| h.name == "db")
        .unwrap()
        .clone();
    laptop
        .hosts
        .upsert(
            Some(db.id.clone()),
            HostDraft {
                port: 22,
                ..draft("db")
            },
        )
        .unwrap();
    laptop.settings.set("homeLayout", json!("cards")).unwrap();

    let backup = SyncDocument::from_json(&container::open(PASSPHRASE, &file).unwrap()).unwrap();
    let preview = restore::preview(&laptop.document(), &backup, RestoreMode::Replace);
    let removed: Vec<&str> = preview.removed.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(removed, ["extra", "mine"]);
    let changed: Vec<&str> = preview.changed.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(changed, ["db"]);
    assert!(preview.added.is_empty());
    assert_eq!(preview.settings, ["homeLayout"]);

    laptop.restore(&file, RestoreMode::Replace, &merge_keeping_here());
    assert_eq!(names(&laptop), names(&studio));
    assert!(laptop.hosts.get(&extra.id).is_none());
    assert_eq!(laptop.hosts.get(&db.id).unwrap().port, 2222);
    assert_eq!(laptop.snippets.list(), studio.snippets.list());
    assert_eq!(laptop.settings.sections()["homeLayout"], json!("list"));
}

#[test]
fn merge_adds_what_is_new_asks_about_differences_and_never_deletes() {
    let studio = studio();
    let file = studio.export();
    let mut laptop = Computer::new();
    laptop.restore(&file, RestoreMode::Replace, &merge_keeping_here());
    let extra = laptop.hosts.upsert(None, draft("extra")).unwrap();
    let db = laptop
        .hosts
        .list()
        .iter()
        .find(|h| h.name == "db")
        .unwrap()
        .clone();
    laptop
        .hosts
        .upsert(
            Some(db.id.clone()),
            HostDraft {
                port: 22,
                ..draft("db")
            },
        )
        .unwrap();
    let disk = laptop.snippets.list()[0].clone();
    laptop.snippets.delete(&disk.id).unwrap();

    let backup = SyncDocument::from_json(&container::open(PASSPHRASE, &file).unwrap()).unwrap();
    let preview = restore::preview(&laptop.document(), &backup, RestoreMode::Merge);
    let added: Vec<&str> = preview.added.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(added, ["disk"]);
    let conflicts: Vec<&str> = preview.conflicts.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(conflicts, ["db"]);
    assert!(preview.removed.is_empty());

    // Keep this computer's `db`.
    laptop.restore(&file, RestoreMode::Merge, &merge_keeping_here());
    assert!(laptop.hosts.get(&extra.id).is_some(), "merge never deletes");
    assert_eq!(laptop.hosts.get(&db.id).unwrap().port, 22);
    assert!(laptop.snippets.list().iter().any(|s| s.id == disk.id));

    // Take the Backup's.
    let choices = RestoreChoices {
        clash: NameClash::Skip,
        take_backup: [ItemKey {
            kind: ItemKind::Host,
            id: db.id.to_string(),
        }]
        .into(),
    };
    laptop.restore(&file, RestoreMode::Merge, &choices);
    assert_eq!(laptop.hosts.get(&db.id).unwrap().port, 2222);
    assert!(laptop.hosts.get(&extra.id).is_some());
}

#[test]
fn a_backup_host_whose_name_is_taken_here_is_skipped_or_renamed() {
    let studio = studio();
    let file = studio.export();
    let mut laptop = Computer::new();
    let local_bastion = laptop.hosts.upsert(None, draft("bastion")).unwrap();
    let backup = SyncDocument::from_json(&container::open(PASSPHRASE, &file).unwrap()).unwrap();
    let preview = restore::preview(&laptop.document(), &backup, RestoreMode::Merge);
    assert_eq!(preview.clashes, ["bastion"]);

    let mut skipping = Computer::new();
    skipping
        .hosts
        .insert(local_bastion.id.clone(), draft("bastion"))
        .unwrap();
    skipping.restore(&file, RestoreMode::Merge, &merge_keeping_here());
    let bastions = skipping
        .hosts
        .list()
        .iter()
        .filter(|h| h.name.starts_with("bastion"))
        .count();
    assert_eq!(bastions, 1);
    let web = skipping
        .hosts
        .list()
        .iter()
        .find(|h| h.name == "web")
        .unwrap();
    assert_eq!(
        web.jump_host.as_ref(),
        Some(&local_bastion.id),
        "uses the Host here"
    );

    laptop.restore(
        &file,
        RestoreMode::Merge,
        &RestoreChoices {
            clash: NameClash::Rename,
            take_backup: HashSet::new(),
        },
    );
    let mut names = names(&laptop);
    names.sort();
    assert_eq!(names, ["bastion", "bastion (2)", "db", "web"]);
}

#[test]
fn a_document_from_a_newer_app_is_refused() {
    let document = studio().document();
    for field in ["version", "hostsVersion", "snippetsVersion"] {
        let mut value: Value = serde_json::from_slice(&document.to_json()).unwrap();
        let newer = value[field].as_u64().unwrap() + 1;
        value[field] = newer.into();
        assert!(
            matches!(
                SyncDocument::from_json(value.to_string().as_bytes()),
                Err(DocumentError::NewerVersion)
            ),
            "{field}"
        );
    }
    assert!(matches!(
        SyncDocument::from_json(br#"{"format":"sshastra-hosts","version":25}"#),
        Err(DocumentError::Corrupt(_))
    ));
}

#[test]
fn an_older_documents_hosts_are_read_through_the_host_file_migration() {
    let mut value: Value = serde_json::from_slice(&studio().document().to_json()).unwrap();
    value["hostsVersion"] = 19.into();
    let document = SyncDocument::from_json(value.to_string().as_bytes()).unwrap();
    let data = document.data().unwrap();
    // Version 24 added Durable Terminals: an older file cannot have opted in.
    assert!(data.hosts.iter().all(|h| !h.durable_terminal));
    assert_eq!(data.hosts.len(), 3);
}

#[test]
fn the_document_has_the_adr_shape() {
    let document = studio().document();
    let value: Value = serde_json::from_slice(&document.to_json()).unwrap();
    assert_eq!(value["format"], "sshastra-backup");
    assert_eq!(value["writtenBy"], "Studio Mac");
    let ids: Vec<(String, String)> = value["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| {
            (
                i["kind"].as_str().unwrap().to_owned(),
                i["id"].as_str().unwrap().to_owned(),
            )
        })
        .collect();
    for (kind, id) in [
        ("setting", "terminal.fontSize"),
        ("setting", "appearance.theme"),
        ("setting", "homeLayout"),
        ("trigger", "t1"),
        ("order", "hosts:root"),
        ("order", "groups:root"),
        ("order", "snippets"),
        ("order", "triggers"),
    ] {
        assert!(ids.contains(&(kind.into(), id.into())), "{kind} {id}");
    }
    assert!(!ids.iter().any(|(_, id)| id == "triggers.rules"));
}

#[test]
fn a_backup_file_round_trips_and_a_wrong_passphrase_or_damage_is_refused() {
    use sshastra_core::sync::backup::{self, BackupError};
    use sshastra_core::sync::container::ContainerError;
    let studio = studio();
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("all.sshastra-backup");
    backup::export_to(&path, PASSPHRASE, &studio.document()).unwrap();
    assert_eq!(
        backup::read_from(&path, PASSPHRASE).unwrap(),
        studio.document()
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    assert!(matches!(
        backup::read_from(&path, "not the passphrase"),
        Err(BackupError::Container(
            ContainerError::WrongPassphraseOrDamaged
        ))
    ));
    let mut bytes = std::fs::read(&path).unwrap();
    let middle = bytes.len() / 2;
    bytes[middle] ^= 0x10;
    std::fs::write(&path, &bytes).unwrap();
    assert!(matches!(
        backup::read_from(&path, PASSPHRASE),
        Err(BackupError::Container(
            ContainerError::WrongPassphraseOrDamaged
        ))
    ));
    let big = dir.path().join("big.sshastra-backup");
    let file = std::fs::File::create(&big).unwrap();
    file.set_len(container::MAX_FILE_SIZE as u64 + 1).unwrap();
    assert!(matches!(
        backup::read_from(&big, PASSPHRASE),
        Err(BackupError::Container(ContainerError::TooLarge))
    ));
}
