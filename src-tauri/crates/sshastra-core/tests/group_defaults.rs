//! Group defaults: a Host in a Group uses the Group's user, port, Jump host,
//! proxy, keepalive, colour scheme and Tags where it sets none itself, the
//! nearest Group first, then the global settings.

use std::path::PathBuf;

use sshastra_core::hosts::{
    GroupDefaults, GroupId, HostAuth, HostDefault, HostDraft, HostId, HostStore, HostStoreError,
};
use sshastra_core::proxy::{HostProxy, ProxyConfig, ProxyKind};

fn draft(name: &str) -> HostDraft {
    HostDraft {
        name: name.into(),
        tags: Vec::new(),
        icon: None,
        color: None,
        address: format!("{name}.example.test"),
        port: 0,
        user: String::new(),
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

fn store() -> (tempfile::TempDir, PathBuf, HostStore) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("hosts.json");
    let store = HostStore::open(&path).unwrap();
    (dir, path, store)
}

fn socks(port: u16) -> HostProxy {
    HostProxy::Override(ProxyConfig {
        kind: ProxyKind::Socks5,
        address: "proxy.example.test".into(),
        port,
        username: None,
    })
}

#[test]
fn the_nearest_group_wins_and_the_host_wins_over_every_group() {
    let (_dir, path, mut store) = store();
    let outer = store.create_group("Production", None).unwrap();
    let inner = store.create_group("Web", Some(outer.id.clone())).unwrap();
    let bastion = store.create(
        HostDraft {
            user: "admin".into(),
            ..draft("bastion")
        },
        None,
    );
    let bastion = bastion.unwrap();
    store
        .set_group_defaults(
            &outer.id,
            GroupDefaults {
                user: Some("deploy".into()),
                port: Some(2200),
                jump_host: Some(bastion.id.clone()),
                proxy: socks(1080),
                keepalive_seconds: Some(15),
                terminal_scheme: Some("ember".into()),
                tags: vec!["prod".into()],
            },
        )
        .unwrap();
    store
        .set_group_defaults(
            &inner.id,
            GroupDefaults {
                port: Some(2222),
                tags: vec!["web".into()],
                ..GroupDefaults::default()
            },
        )
        .unwrap();
    let web = store.create(draft("web"), Some(inner.id.clone())).unwrap();
    let own = store
        .create(
            HostDraft {
                user: "root".into(),
                port: 22,
                keepalive_seconds: Some(0),
                tags: vec!["mine".into()],
                ..draft("own")
            },
            Some(inner.id.clone()),
        )
        .unwrap();

    let store = HostStore::open(&path).unwrap();
    let resolved = store.resolve(&web.id).unwrap();
    assert_eq!(resolved.host.user, "deploy");
    assert_eq!(resolved.host.port, 2222);
    assert_eq!(resolved.host.jump_host, Some(bastion.id.clone()));
    assert_eq!(resolved.host.proxy, socks(1080));
    assert_eq!(resolved.host.keepalive_seconds, Some(15));
    assert_eq!(resolved.host.terminal_scheme.as_deref(), Some("ember"));
    assert_eq!(resolved.host.tags, ["web"]);
    assert_eq!(
        resolved.inherited[&HostDefault::User],
        Some(outer.id.clone())
    );
    assert_eq!(
        resolved.inherited[&HostDefault::Port],
        Some(inner.id.clone())
    );
    assert_eq!(
        resolved.inherited[&HostDefault::Tags],
        Some(inner.id.clone())
    );

    let resolved = store.resolve(&own.id).unwrap();
    assert_eq!(resolved.host.user, "root");
    assert_eq!(resolved.host.port, 22);
    assert_eq!(resolved.host.keepalive_seconds, Some(0));
    assert_eq!(resolved.host.tags, ["mine"]);
    assert_eq!(resolved.host.jump_host, Some(bastion.id.clone()));
    assert!(!resolved.inherited.contains_key(&HostDefault::User));
    assert!(!resolved.inherited.contains_key(&HostDefault::Port));
    assert!(resolved.inherited.contains_key(&HostDefault::JumpHost));

    // The stored Host keeps only its own values.
    assert_eq!(store.get(&web.id).unwrap().user, "");
    assert_eq!(store.get(&web.id).unwrap().port, 0);
}

#[test]
fn without_any_group_value_the_global_settings_apply() {
    let (_dir, _path, mut store) = store();
    let group = store.create_group("Empty", None).unwrap();
    let host = store
        .create(
            HostDraft {
                user: "me".into(),
                ..draft("plain")
            },
            Some(group.id.clone()),
        )
        .unwrap();

    let resolved = store.resolve(&host.id).unwrap();
    assert_eq!(resolved.host.port, 22);
    assert_eq!(resolved.inherited[&HostDefault::Port], None);
    assert_eq!(resolved.host.proxy, HostProxy::Inherit);
    assert_eq!(resolved.host.keepalive_seconds, None);
    assert_eq!(resolved.host.terminal_scheme, None);
    assert_eq!(resolved.host.jump_host, None);
    assert!(resolved.host.tags.is_empty());
    assert_eq!(resolved.inherited.len(), 1);
}

#[test]
fn the_jump_chain_follows_jump_hosts_set_on_groups() {
    let (_dir, _path, mut store) = store();
    let outer = store.create_group("Behind", None).unwrap();
    let bastion = store
        .create(
            HostDraft {
                user: "admin".into(),
                ..draft("bastion")
            },
            Some(outer.id.clone()),
        )
        .unwrap();
    store
        .set_group_defaults(
            &outer.id,
            GroupDefaults {
                user: Some("deploy".into()),
                jump_host: Some(bastion.id.clone()),
                ..GroupDefaults::default()
            },
        )
        .unwrap();
    let web = store.create(draft("web"), Some(outer.id.clone())).unwrap();

    let chain = store.jump_chain(&web.id).unwrap();
    let names: Vec<_> = chain
        .iter()
        .map(|h| (h.name.as_str(), h.user.as_str(), h.port))
        .collect();
    // The bastion is in the Group too, but never its own Jump host.
    assert_eq!(names, [("bastion", "admin", 22), ("web", "deploy", 22)]);
}

#[test]
fn a_host_without_a_user_anywhere_cannot_connect() {
    let (_dir, _path, mut store) = store();
    let host = store.create(draft("nobody"), None).unwrap();
    assert!(matches!(
        store.jump_chain(&host.id),
        Err(HostStoreError::Invalid("user"))
    ));
}

#[test]
fn group_defaults_that_make_jump_hosts_loop_are_refused() {
    let (_dir, _path, mut store) = store();
    let a_group = store.create_group("A", None).unwrap();
    let b_group = store.create_group("B", None).unwrap();
    let a = store.create(draft("a"), Some(a_group.id.clone())).unwrap();
    let b = store.create(draft("b"), Some(b_group.id.clone())).unwrap();
    store
        .set_group_defaults(
            &a_group.id,
            GroupDefaults {
                jump_host: Some(b.id.clone()),
                ..GroupDefaults::default()
            },
        )
        .unwrap();

    let looped = store.set_group_defaults(
        &b_group.id,
        GroupDefaults {
            jump_host: Some(a.id.clone()),
            ..GroupDefaults::default()
        },
    );
    assert!(matches!(looped, Err(HostStoreError::JumpHostCycle(_))));
    assert_eq!(store.groups()[1].defaults, GroupDefaults::default());

    // Nor may a Host move to where its Group's Jump host leads back to it.
    let c_group = store.create_group("C", None).unwrap();
    store
        .set_group_defaults(
            &c_group.id,
            GroupDefaults {
                jump_host: Some(a.id.clone()),
                ..GroupDefaults::default()
            },
        )
        .unwrap();
    assert!(matches!(
        store.move_host(&b.id, Some(c_group.id.clone()), 0),
        Err(HostStoreError::JumpHostCycle(_))
    ));
}

#[test]
fn a_host_that_is_a_group_jump_host_cannot_be_deleted() {
    let (_dir, _path, mut store) = store();
    let group = store.create_group("Behind", None).unwrap();
    let bastion = store.create(draft("bastion"), None).unwrap();
    store
        .set_group_defaults(
            &group.id,
            GroupDefaults {
                jump_host: Some(bastion.id.clone()),
                ..GroupDefaults::default()
            },
        )
        .unwrap();
    assert!(matches!(
        store.delete(&bastion.id),
        Err(HostStoreError::InUseAsJumpHost { by }) if by == "Behind"
    ));
}

#[test]
fn group_defaults_are_cleaned_and_checked() {
    let (_dir, path, mut store) = store();
    let group = store.create_group("Work", None).unwrap();
    let saved = store
        .set_group_defaults(
            &group.id,
            GroupDefaults {
                user: Some("  ".into()),
                port: Some(0),
                terminal_scheme: Some(" ember ".into()),
                tags: vec![" a ".into(), "A".into(), "".into()],
                ..GroupDefaults::default()
            },
        )
        .unwrap();
    assert_eq!(
        saved.defaults,
        GroupDefaults {
            terminal_scheme: Some("ember".into()),
            tags: vec!["a".into()],
            ..GroupDefaults::default()
        }
    );
    assert_eq!(HostStore::open(&path).unwrap().groups()[0], saved);

    let missing = store.set_group_defaults(
        &group.id,
        GroupDefaults {
            jump_host: Some(HostId::from("gone".to_owned())),
            ..GroupDefaults::default()
        },
    );
    assert!(matches!(missing, Err(HostStoreError::NotFound(_))));
    assert!(matches!(
        store.set_group_defaults(&GroupId::from("nope".to_owned()), GroupDefaults::default()),
        Err(HostStoreError::GroupNotFound(_))
    ));
}

#[test]
fn a_draft_tested_in_a_group_uses_the_group_defaults() {
    let (_dir, _path, mut store) = store();
    let group = store.create_group("Work", None).unwrap();
    store
        .set_group_defaults(
            &group.id,
            GroupDefaults {
                user: Some("deploy".into()),
                ..GroupDefaults::default()
            },
        )
        .unwrap();
    let hops = store
        .draft_jump_chain(None, draft("new"), Some(group.id.clone()))
        .unwrap();
    assert_eq!(hops[0].user, "deploy");
    assert_eq!(hops[0].port, 22);
}

/// A store with Group "Behind" whose defaults are user `deploy` and Jump host
/// `bastion` (at the top level), holding `web`, which sets neither.
fn behind_bastion() -> (tempfile::TempDir, PathBuf, HostStore) {
    let (dir, path, mut store) = store();
    let group = store.create_group("Behind", None).unwrap();
    let bastion = store
        .create(
            HostDraft {
                user: "admin".into(),
                ..draft("bastion")
            },
            None,
        )
        .unwrap();
    store
        .set_group_defaults(
            &group.id,
            GroupDefaults {
                user: Some("deploy".into()),
                jump_host: Some(bastion.id),
                tags: vec!["prod".into()],
                ..GroupDefaults::default()
            },
        )
        .unwrap();
    store.create(draft("web"), Some(group.id)).unwrap();
    (dir, path, store)
}

fn route(store: &HostStore, name: &str) -> Vec<(String, String)> {
    let host = store.list().iter().find(|h| h.name == name).unwrap();
    store
        .jump_chain(&host.id)
        .unwrap()
        .into_iter()
        .map(|hop| (hop.name, hop.user))
        .collect()
}

#[test]
fn an_export_file_keeps_group_defaults_and_their_jump_host_follows() {
    let (_a, _path, source) = behind_bastion();
    let file = source.export();

    let (_b, _path, mut target) = store();
    target.import(&file).unwrap();

    let group = &target.groups()[0];
    let bastion = target.list().iter().find(|h| h.name == "bastion").unwrap();
    assert_eq!(group.defaults.jump_host.as_ref(), Some(&bastion.id));
    assert_eq!(group.defaults.user.as_deref(), Some("deploy"));
    assert_eq!(group.defaults.tags, ["prod"]);
    assert_eq!(
        route(&target, "web"),
        [
            ("bastion".to_owned(), "admin".to_owned()),
            ("web".to_owned(), "deploy".to_owned())
        ]
    );
}

#[test]
fn a_selected_export_takes_the_jump_host_a_host_inherits() {
    let (dir, _path, source) = behind_bastion();
    let web = source.list().iter().find(|h| h.name == "web").unwrap();
    let file = dir.path().join("web.json");
    source
        .export_selection_to(std::slice::from_ref(&web.id), &file)
        .unwrap();

    let (_b, _path, mut target) = store();
    target.import_from(&file).unwrap();
    let mut names: Vec<_> = target.list().iter().map(|h| h.name.clone()).collect();
    names.sort();
    assert_eq!(names, ["bastion", "web"]);
    assert_eq!(route(&target, "web").len(), 2);
}

#[test]
fn an_imported_group_default_whose_jump_host_is_missing_is_dropped() {
    let (_a, _path, source) = behind_bastion();
    let mut file: serde_json::Value = serde_json::from_str(&source.export()).unwrap();
    // Keep only `web`: its Group's Jump host is not in the file.
    file["hosts"]
        .as_array_mut()
        .unwrap()
        .retain(|host| host["name"] == "web");

    let (_b, _path, mut target) = store();
    target.import(&file.to_string()).unwrap();
    assert_eq!(target.groups()[0].defaults.jump_host, None);
    assert_eq!(target.groups()[0].defaults.user.as_deref(), Some("deploy"));
    assert_eq!(
        route(&target, "web"),
        [("web".to_owned(), "deploy".to_owned())]
    );
}

#[test]
fn an_existing_group_keeps_its_own_defaults_on_import() {
    let (_a, _path, source) = behind_bastion();
    let (_b, _path, mut target) = store();
    let group = target.create_group("Behind", None).unwrap();
    target
        .set_group_defaults(
            &group.id,
            GroupDefaults {
                user: Some("ops".into()),
                ..GroupDefaults::default()
            },
        )
        .unwrap();

    target.import(&source.export()).unwrap();
    assert_eq!(target.groups().len(), 1);
    assert_eq!(target.groups()[0].defaults.user.as_deref(), Some("ops"));
    assert_eq!(
        route(&target, "web"),
        [("web".to_owned(), "ops".to_owned())]
    );
}

#[test]
fn adding_a_tag_to_a_host_that_shows_its_group_tags_keeps_them() {
    use sshastra_core::hosts::HostTagChange;

    let (_dir, _path, mut store) = behind_bastion();
    let web = store
        .list()
        .iter()
        .find(|h| h.name == "web")
        .unwrap()
        .id
        .clone();
    store
        .edit_host_tags(std::slice::from_ref(&web), HostTagChange::Add, "eu")
        .unwrap();
    assert_eq!(store.get(&web).unwrap().tags, ["prod", "eu"]);
}
