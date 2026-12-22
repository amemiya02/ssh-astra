//! Exporting the Host list (Hosts, Groups, Port forwards) to a versioned file
//! and importing it, e.g. on another machine.

use std::collections::HashMap;
use std::path::PathBuf;

use sshastra_core::agent::AgentPermission;
use sshastra_core::credentials::{CredentialKind, CredentialVault, MemoryVault};
use sshastra_core::forward::{ForwardDraft, ForwardKind};
use sshastra_core::hosts::{
    AltKey, EnvironmentVariable, GroupId, HostAuth, HostColor, HostDraft, HostIcon, HostId,
    HostStore, HostStoreError, HostTerminalOptions, HostTree, KnockPort, KnockProtocol, PortKnock,
    TerminalDirectory,
};
use sshastra_core::terminal::{LoginCommand, TerminalDelete};

fn store() -> (tempfile::TempDir, HostStore) {
    let dir = tempfile::tempdir().unwrap();
    let store = HostStore::open(dir.path().join("hosts.json")).unwrap();
    (dir, store)
}

#[test]
fn selected_export_round_trips_only_selected_hosts_their_transitive_jump_hosts_and_groups() {
    let (dir, mut store) = populated();
    let web = store
        .list()
        .iter()
        .find(|h| h.name == "web")
        .unwrap()
        .id
        .clone();
    let worker = store
        .upsert(
            None,
            HostDraft {
                jump_host: Some(web),
                agent_access: AgentPermission::Approval,
                ..draft("worker")
            },
        )
        .unwrap()
        .id;
    let direct = store.upsert(None, draft("direct")).unwrap().id;
    let path = dir.path().join("selected.json");
    store
        .export_selection_to(&[worker.clone(), direct, worker], &path)
        .unwrap();
    let exported = std::fs::read_to_string(&path).unwrap();
    assert!(!exported.contains("agentAccess"));
    assert!(matches!(
        store.export_selection_to(&[HostId::from("missing".to_owned())], &path),
        Err(HostStoreError::NotFound(_))
    ));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), exported);
    let mut imported = HostStore::open(dir.path().join("imported.json")).unwrap();
    let summary = imported.import_from(&path).unwrap();
    assert_eq!(summary.hosts_added, 4);
    assert_eq!(summary.groups_added, 2);
    assert_eq!(
        imported
            .groups()
            .iter()
            .map(|g| g.name.as_str())
            .collect::<Vec<_>>(),
        ["prod", "eu"]
    );
    let worker = imported.list().iter().find(|h| h.name == "worker").unwrap();
    let chain = imported.jump_chain(&worker.id).unwrap();
    assert_eq!(
        chain
            .iter()
            .map(|host| host.name.as_str())
            .collect::<Vec<_>>(),
        ["bastion", "web", "worker"]
    );
    assert!(imported.list().iter().any(|h| h.name == "direct"));
    assert!(imported.list().iter().all(|h| h.name != "loose"));
}

fn draft(name: &str) -> HostDraft {
    HostDraft {
        name: name.into(),
        tags: Vec::new(),
        icon: None,
        color: None,
        address: format!("{name}.example.com"),
        port: 22,
        user: "deploy".into(),
        auth: HostAuth::Password,
        jump_host: None,
        terminal_scheme: None,
        identities_only: false,
        forward_agent: false,
        forward_x11: false,
        allow_legacy_algorithms: false,
        open_on_startup: false,
        agent_access: Default::default(),
        proxy: Default::default(),
        keepalive_seconds: None,
        post_login_commands: Vec::new(),
        terminal_charset: None,
        terminal_backspace: None,
        default_directory: None,
        durable_terminal: false,
        in_terminal_downloads: Default::default(),
        notes: String::new(),
        elevated_files: false,
        port_knock: None,
        terminal: Default::default(),
    }
}

fn local(bind_port: u16) -> ForwardDraft {
    ForwardDraft {
        label: "db".into(),
        auto_start: false,
        on_demand: false,
        kind: ForwardKind::Local {
            bind_address: "127.0.0.1".into(),
            bind_port,
            remote_host: "db.internal".into(),
            remote_port: 5432,
        },
    }
}

/// A library with nested Groups, a Jump host, a key file and Port forwards.
fn populated() -> (tempfile::TempDir, HostStore) {
    let (dir, mut store) = store();
    let prod = store.create_group("prod", None).unwrap();
    let eu = store.create_group("eu", Some(prod.id.clone())).unwrap();
    store.create_group("staging", None).unwrap();
    let bastion = store.upsert(None, draft("bastion")).unwrap();
    let web = store
        .upsert(
            None,
            HostDraft {
                tags: vec!["  Production ".into(), "East Coast".into()],
                icon: Some(HostIcon::Server),
                color: Some(HostColor::Magenta),
                jump_host: Some(bastion.id.clone()),
                auth: HostAuth::Key {
                    identity_file: PathBuf::from("~/.ssh/id_ed25519"),
                },
                terminal_scheme: Some("ember".into()),
                identities_only: true,
                forward_agent: false,
                forward_x11: false,
                allow_legacy_algorithms: false,
                proxy: Default::default(),
                keepalive_seconds: None,
                // An ordered list with delays and a text to wait for.
                post_login_commands: vec![
                    LoginCommand {
                        command: "cd /srv/www".into(),
                        delay_ms: 0,
                        wait_for: None,
                    },
                    LoginCommand {
                        command: "sudo -i".into(),
                        delay_ms: 1500,
                        wait_for: Some("$ ".into()),
                    },
                ],
                terminal_charset: None,
                terminal_backspace: None,
                default_directory: Some("/srv/www".into()),
                ..draft("web")
            },
        )
        .unwrap();
    store.upsert(None, draft("loose")).unwrap();
    store.save_forward(&web.id, None, local(15432)).unwrap();
    // Every kind of rule, one starting with its Host, travels with it.
    store
        .save_forward(
            &web.id,
            None,
            ForwardDraft {
                label: "dev server".into(),
                auto_start: true,
                on_demand: false,
                kind: ForwardKind::Remote {
                    bind_address: "localhost".into(),
                    bind_port: 9000,
                    local_host: "127.0.0.1".into(),
                    local_port: 3000,
                },
            },
        )
        .unwrap();
    store
        .save_forward(
            &web.id,
            None,
            ForwardDraft {
                label: String::new(),
                auto_start: false,
                on_demand: true,
                kind: ForwardKind::Dynamic {
                    bind_address: "127.0.0.1".into(),
                    bind_port: 1080,
                },
            },
        )
        .unwrap();
    store.move_host(&bastion.id, Some(prod.id), 0).unwrap();
    store.move_host(&web.id, Some(eu.id), 0).unwrap();
    (dir, store)
}

/// `tree` with every id replaced by the one at the same position in `to`.
fn renamed(tree: &HostTree, to: &HostTree) -> HostTree {
    let groups: HashMap<GroupId, GroupId> = tree
        .groups
        .iter()
        .zip(&to.groups)
        .map(|(a, b)| (a.id.clone(), b.id.clone()))
        .collect();
    let hosts: HashMap<HostId, HostId> = tree
        .hosts
        .iter()
        .zip(&to.hosts)
        .map(|(a, b)| (a.id.clone(), b.id.clone()))
        .collect();
    let mut out = tree.clone();
    for g in &mut out.groups {
        g.id = groups[&g.id].clone();
        g.parent_id = g.parent_id.as_ref().map(|p| groups[p].clone());
    }
    for (h, target) in out.hosts.iter_mut().zip(&to.hosts) {
        h.id = hosts[&h.id].clone();
        h.group_id = h.group_id.as_ref().map(|g| groups[g].clone());
        h.jump_host = h.jump_host.as_ref().map(|j| hosts[j].clone());
        for (f, t) in h.forwards.iter_mut().zip(&target.forwards) {
            f.id = t.id.clone();
        }
    }
    out
}

#[test]
fn exports_and_imports_bookmarks_with_each_host() {
    let (_source_dir, mut source) = store();
    let web = source.upsert(None, draft("web")).unwrap();
    let other = source.upsert(None, draft("other")).unwrap();
    source.add_bookmark(&web.id, "/srv/web").unwrap();
    source.rename_bookmark(&web.id, "/srv/web", "Live").unwrap();
    source.add_bookmark(&other.id, "/").unwrap();

    let (target_dir, mut target) = store();
    target.import(&source.export()).unwrap();
    let reopened = HostStore::open(target_dir.path().join("hosts.json")).unwrap();
    assert_eq!(reopened.list()[0].name, "web");
    assert_ne!(reopened.list()[0].id, web.id);
    assert_eq!(reopened.list()[0].bookmarks[0].path, "/srv/web");
    assert_eq!(
        reopened.list()[0].bookmarks[0].name.as_deref(),
        Some("Live")
    );
    assert_eq!(reopened.list()[1].name, "other");
    assert_eq!(reopened.list()[1].bookmarks[0].path, "/");
    assert_eq!(reopened.list()[1].bookmarks[0].name, None);
}

#[test]
fn exports_and_imports_an_http_forward_with_its_listening_end_and_auto_start() {
    let (source_dir, mut source) = store();
    let web = source.upsert(None, draft("web")).unwrap();
    let saved = source
        .save_forward(
            &web.id,
            None,
            ForwardDraft {
                label: " web proxy ".into(),
                auto_start: true,
                on_demand: false,
                kind: ForwardKind::Http {
                    bind_address: " ".into(),
                    bind_port: 8080,
                },
            },
        )
        .unwrap();
    let file = source_dir.path().join("export.json");
    source.export_to(&file).unwrap();
    let exported: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    assert_eq!(
        exported["hosts"][0]["forwards"][0],
        serde_json::json!({
            "id": saved.id,
            "type": "http",
            "label": "web proxy",
            "autoStart": true,
            "bindAddress": "127.0.0.1",
            "bindPort": 8080
        })
    );

    let (target_dir, mut target) = store();
    target.import_from(&file).unwrap();
    let reopened = HostStore::open(target_dir.path().join("hosts.json")).unwrap();
    let imported = &reopened.list()[0].forwards[0];
    assert_ne!(imported.id, saved.id);
    assert_eq!(imported.label, saved.label);
    assert_eq!(imported.auto_start, saved.auto_start);
    assert_eq!(imported.kind, saved.kind);
}

#[test]
fn an_automatic_port_travels_as_port_zero_and_stays_automatic() {
    let (source_dir, mut source) = store();
    let web = source.upsert(None, draft("web")).unwrap();
    let saved = source.save_forward(&web.id, None, local(0)).unwrap();
    let file = source_dir.path().join("export.json");
    source.export_to(&file).unwrap();
    let exported: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    assert_eq!(exported["hosts"][0]["forwards"][0]["bindPort"], 0);

    let (target_dir, mut target) = store();
    target.import_from(&file).unwrap();
    let reopened = HostStore::open(target_dir.path().join("hosts.json")).unwrap();
    assert_eq!(reopened.list()[0].forwards[0].kind, saved.kind);
}

#[test]
fn exporting_then_importing_into_an_empty_store_gives_the_same_host_list() {
    let (_a, source) = populated();
    let file = source.export();

    let (_b, mut target) = store();
    let summary = target.import(&file).unwrap();

    let imported = target.tree();
    assert_eq!(imported.hosts.len(), 3);
    assert_eq!(imported.groups.len(), 3);
    let web = imported
        .hosts
        .iter()
        .find(|host| host.name == "web")
        .unwrap();
    assert_eq!(web.tags, ["Production", "East Coast"]);
    assert_eq!(web.icon, Some(HostIcon::Server));
    assert_eq!(web.color, Some(HostColor::Magenta));
    let commands: Vec<_> = web
        .post_login_commands
        .iter()
        .map(|c| (c.command.as_str(), c.delay_ms, c.wait_for.as_deref()))
        .collect();
    assert_eq!(
        commands,
        [("cd /srv/www", 0, None), ("sudo -i", 1500, Some("$ "))]
    );
    let exported: serde_json::Value = serde_json::from_str(&file).unwrap();
    let exported_web = exported["hosts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|host| host["name"] == "web")
        .unwrap();
    assert_eq!(
        exported_web["tags"],
        serde_json::json!(["Production", "East Coast"])
    );
    assert_eq!(exported["version"], 34);
    assert_eq!(exported_web["icon"], "server");
    assert_eq!(exported_web["color"], "magenta");
    assert_eq!(renamed(&source.tree(), &imported), imported);
    assert_eq!(summary.hosts_added, 3);
    assert_eq!(summary.groups_added, 3);
    assert!(summary.skipped_hosts.is_empty());
}

#[test]
fn importing_hosts_cannot_enable_startup_connections() {
    use sshastra_core::proxy::HostProxy;

    let (_a, mut source) = store();
    let startup = HostDraft {
        open_on_startup: true,
        agent_access: Default::default(),
        proxy: HostProxy::ProxyCommand("nc %h %p".into()),
        ..draft("web")
    };
    source.upsert(None, startup.clone()).unwrap();
    source
        .upsert(
            None,
            HostDraft {
                name: "existing".into(),
                ..startup.clone()
            },
        )
        .unwrap();

    let (_b, mut target) = store();
    target
        .upsert(
            None,
            HostDraft {
                name: "existing".into(),
                ..startup
            },
        )
        .unwrap();
    let report = target.import(&source.export()).unwrap();

    assert_eq!(report.skipped_hosts, ["existing"]);
    assert!(target.list()[0].open_on_startup);
    assert_eq!(target.list()[1].name, "web");
    assert!(!target.list()[1].open_on_startup);
}

#[test]
fn importing_enforces_tag_limits_and_normalization() {
    let (_a, source) = populated();
    let mut exported: serde_json::Value = serde_json::from_str(&source.export()).unwrap();
    exported["hosts"][1]["tags"] = serde_json::json!([
        "  Production ",
        "production",
        "  ",
        "abcdefghijklmnopqrstuvwxyz1234567890",
        "3",
        "4",
        "5",
        "6",
        "7",
        "8",
        "9",
        "10",
        "11"
    ]);

    let (_b, mut target) = store();
    target.import(&exported.to_string()).unwrap();
    assert_eq!(
        target.list()[1].tags,
        [
            "Production",
            "abcdefghijklmnopqrstuvwxyz123456",
            "3",
            "4",
            "5",
            "6",
            "7",
            "8",
            "9",
            "10"
        ]
    );
}

#[test]
fn a_hosts_default_directory_travels_with_it() {
    let (_a, source) = populated();
    let (_b, mut target) = store();

    target.import(&source.export()).unwrap();

    let web = target
        .list()
        .iter()
        .find(|h| h.name == "web")
        .cloned()
        .unwrap();
    assert_eq!(web.default_directory.as_deref(), Some("/srv/www"));
}

#[test]
fn an_export_file_holds_no_credentials() {
    let (_dir, store) = populated();
    let vault = MemoryVault::default();
    for host in store.list() {
        vault
            .set(&host.id, CredentialKind::Password, "hunter2-password")
            .unwrap();
        vault
            .set(
                &host.id,
                CredentialKind::KeyPassphrase,
                "correct-horse-passphrase",
            )
            .unwrap();
    }

    let file = store.export();

    assert!(!file.contains("hunter2-password"), "{file}");
    assert!(!file.contains("correct-horse-passphrase"), "{file}");
    let lower = file.to_lowercase();
    for field in ["secret", "passphrase", "\"password\":"] {
        assert!(!lower.contains(field), "export has {field}: {file}");
    }
}

#[test]
fn importing_an_older_version_file_migrates_it() {
    // Version 1: no Groups, no Port forwards.
    let v1 = r#"{"version":1,"hosts":[
        {"id":"a","name":"bastion","address":"b.example.com","port":22,"user":"u","auth":{"type":"password"}},
        {"id":"b","name":"web","address":"w.example.com","port":2222,"user":"u","auth":{"type":"password"},"jumpHost":"a"}
    ]}"#;
    let (_dir, mut store) = store();

    store.import(v1).unwrap();

    let tree = store.tree();
    assert!(tree.groups.is_empty());
    let [bastion, web] = &tree.hosts[..] else {
        panic!("{tree:?}")
    };
    assert_eq!(web.port, 2222);
    assert_eq!(web.jump_host.as_ref(), Some(&bastion.id));
    assert!(web.forwards.is_empty());
    assert_eq!(web.group_id, None);
}

#[test]
fn importing_a_version_2_file_keeps_its_groups() {
    let v2 = r#"{"format":"sshastra-hosts","version":2,
        "groups":[{"id":"g","name":"prod","parentId":null}],
        "hosts":[{"id":"h","name":"web","address":"w","port":22,"user":"u","auth":{"type":"password"},"groupId":"g"}]}"#;
    let (_dir, mut store) = store();

    store.import(v2).unwrap();

    let tree = store.tree();
    assert_eq!(tree.groups[0].name, "prod");
    assert_eq!(tree.hosts[0].group_id.as_ref(), Some(&tree.groups[0].id));
}

#[test]
fn an_import_gives_everything_new_ids_and_keeps_references_pointing_at_the_copies() {
    let (_a, source) = populated();
    let (_b, mut target) = store();

    target.import(&source.export()).unwrap();

    let tree = target.tree();
    let original = source.tree();
    let original_forwards: Vec<_> = original.hosts.iter().flat_map(|h| &h.forwards).collect();
    for host in &tree.hosts {
        assert!(original.hosts.iter().all(|h| h.id != host.id));
        for forward in &host.forwards {
            assert!(original_forwards.iter().all(|f| f.id != forward.id));
        }
    }
    let web = tree.hosts.iter().find(|h| h.name == "web").unwrap();
    let bastion = tree.hosts.iter().find(|h| h.name == "bastion").unwrap();
    assert_eq!(web.jump_host.as_ref(), Some(&bastion.id));
    let eu = tree.groups.iter().find(|g| g.name == "eu").unwrap();
    assert_eq!(web.group_id.as_ref(), Some(&eu.id));
    assert_eq!(target.jump_chain(&web.id).unwrap().len(), 2);
}

#[test]
fn a_host_whose_name_is_taken_is_skipped_and_references_use_the_existing_one() {
    let (_a, source) = populated();
    let (_b, mut target) = store();
    let mine = target.upsert(None, draft("bastion")).unwrap();
    let prod = target.create_group("prod", None).unwrap();

    let summary = target.import(&source.export()).unwrap();

    assert_eq!(summary.skipped_hosts, vec!["bastion".to_string()]);
    assert_eq!(summary.hosts_added, 2);
    // "prod" is reused; "eu" (inside it) and "staging" are added.
    assert_eq!(summary.groups_added, 2);
    let tree = target.tree();
    assert_eq!(tree.hosts.iter().filter(|h| h.name == "bastion").count(), 1);
    let web = tree.hosts.iter().find(|h| h.name == "web").unwrap();
    assert_eq!(web.jump_host.as_ref(), Some(&mine.id));
    let eu = tree.groups.iter().find(|g| g.name == "eu").unwrap();
    assert_eq!(eu.parent_id.as_ref(), Some(&prod.id));
}

#[test]
fn importing_the_same_file_twice_adds_nothing_the_second_time() {
    let (_a, source) = populated();
    let file = source.export();
    let (_b, mut target) = store();
    target.import(&file).unwrap();

    let summary = target.import(&file).unwrap();

    assert_eq!(summary.hosts_added, 0);
    assert_eq!(summary.groups_added, 0);
    assert_eq!(target.tree().hosts.len(), 3);
    assert_eq!(target.tree().groups.len(), 3);
}

#[test]
fn an_import_survives_a_restart() {
    let (_a, source) = populated();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("hosts.json");
    HostStore::open(&path)
        .unwrap()
        .import(&source.export())
        .unwrap();

    assert_eq!(HostStore::open(&path).unwrap().list().len(), 3);
}

#[test]
fn a_file_that_is_not_a_host_list_changes_nothing() {
    let (_dir, mut store) = populated();
    let before = store.tree();

    for bad in [
        "not json",
        r#"{"format":"something-else","version":3,"groups":[],"hosts":[]}"#,
        r#"{"format":"sshastra-hosts","version":999,"groups":[],"hosts":[]}"#,
    ] {
        assert!(store.import(bad).is_err(), "{bad}");
    }
    assert_eq!(store.tree(), before);
}

#[test]
fn an_import_whose_jump_hosts_loop_changes_nothing() {
    let looped = r#"{"version":3,"groups":[],"hosts":[
        {"id":"a","name":"a","address":"a","port":22,"user":"u","auth":{"type":"password"},"jumpHost":"b"},
        {"id":"b","name":"b","address":"b","port":22,"user":"u","auth":{"type":"password"},"jumpHost":"a"}
    ]}"#;
    let (_dir, mut store) = populated();
    let before = store.tree();

    assert!(matches!(
        store.import(looped),
        Err(HostStoreError::JumpHostCycle(_))
    ));
    assert_eq!(store.tree(), before);
}

#[test]
fn agent_access_is_local_to_the_host_store() {
    use sshastra_core::agent::AgentPermission;

    let (dir, mut source) = store();
    let host = source
        .upsert(
            None,
            HostDraft {
                agent_access: AgentPermission::Read,
                ..draft("build")
            },
        )
        .unwrap();
    let on_disk = HostStore::open(dir.path().join("hosts.json")).unwrap();
    assert_eq!(
        on_disk.get(&host.id).unwrap().agent_access,
        AgentPermission::Read
    );

    let export = source.export();
    assert!(!export.contains("agentAccess"));

    let (_dir, mut target) = store();
    let mut provided: serde_json::Value = serde_json::from_str(&export).unwrap();
    provided["hosts"][0]["agentAccess"] = "approval".into();
    target.import(&provided.to_string()).unwrap();
    assert_eq!(target.list()[0].agent_access, AgentPermission::Off);

    provided["hosts"][0]["agentAccess"] = serde_json::json!({"enabled": true});
    let (_dir, mut target) = store();
    target.import(&provided.to_string()).unwrap();
    assert_eq!(target.list()[0].agent_access, AgentPermission::Off);

    let duplicate = source.duplicate_host(&host.id, "Build copy").unwrap();
    assert_eq!(duplicate.agent_access, AgentPermission::Off);
}

/// A Host list may come from someone else, whose server would then get at
/// this computer's screen.
#[test]
fn importing_hosts_cannot_turn_x11_forwarding_on() {
    let (_dir, mut source) = store();
    let host = source
        .upsert(
            None,
            HostDraft {
                forward_x11: true,
                ..draft("graphical")
            },
        )
        .unwrap();
    let (_dir, mut target) = store();
    target.import(&source.export()).unwrap();
    assert!(!target.list()[0].forward_x11);

    // A copy the user makes keeps the choice.
    assert!(source.duplicate_host(&host.id, "copy").unwrap().forward_x11);
}

#[test]
fn accepting_in_terminal_downloads_is_local_to_the_host_store() {
    use sshastra_core::hosts::InTerminalDownloads;

    let (_dir, mut source) = store();
    let accepting = source
        .upsert(
            None,
            HostDraft {
                in_terminal_downloads: InTerminalDownloads::Accept,
                ..draft("accepting")
            },
        )
        .unwrap();
    source
        .upsert(
            None,
            HostDraft {
                in_terminal_downloads: InTerminalDownloads::Decline,
                ..draft("declining")
            },
        )
        .unwrap();

    let export = source.export();
    let exported: serde_json::Value = serde_json::from_str(&export).unwrap();
    assert!(exported["hosts"][0].get("inTerminalDownloads").is_none());
    assert_eq!(exported["hosts"][1]["inTerminalDownloads"], "decline");

    let mut provided = exported.clone();
    provided["hosts"][0]["inTerminalDownloads"] = "accept".into();
    let (_dir, mut target) = store();
    target.import(&provided.to_string()).unwrap();
    let answers: Vec<_> = target
        .list()
        .iter()
        .map(|host| host.in_terminal_downloads)
        .collect();
    assert_eq!(
        answers,
        [InTerminalDownloads::Ask, InTerminalDownloads::Decline]
    );

    let duplicate = source.duplicate_host(&accepting.id, "copy").unwrap();
    assert_eq!(duplicate.in_terminal_downloads, InTerminalDownloads::Ask);
}

#[test]
fn a_hosts_terminal_options_travel_through_export_and_import() {
    let (_a, mut source) = store();
    let options = HostTerminalOptions {
        terminal_directory: Some(TerminalDirectory::Path {
            path: "~/work".into(),
        }),
        terminal_type: Some("vt220".into()),
        environment: vec![EnvironmentVariable {
            name: "LANG".into(),
            value: "C.UTF-8".into(),
        }],
        terminal_delete: Some(TerminalDelete::Del),
        alt_key: Some(AltKey::Meta),
        idle_keepalive_seconds: Some(300),
    };
    source
        .upsert(
            None,
            HostDraft {
                terminal: options.clone(),
                ..draft("web")
            },
        )
        .unwrap();
    let file = source.export();
    let exported: serde_json::Value = serde_json::from_str(&file).unwrap();
    assert_eq!(exported["hosts"][0]["terminalType"], "vt220");

    let (_b, mut target) = store();
    target.import(&file).unwrap();
    assert_eq!(target.list()[0].terminal, options);
}

#[test]
fn a_hosts_port_knock_travels_through_export_and_import() {
    let (_a, mut source) = store();
    let knock = PortKnock {
        ports: vec![KnockPort {
            port: 7001,
            protocol: KnockProtocol::Udp,
        }],
        delay_ms: 300,
    };
    source
        .upsert(
            None,
            HostDraft {
                port_knock: Some(knock.clone()),
                ..draft("web")
            },
        )
        .unwrap();
    let file = source.export();

    let (_b, mut target) = store();
    target.import(&file).unwrap();
    assert_eq!(target.list()[0].port_knock, Some(knock));
}
