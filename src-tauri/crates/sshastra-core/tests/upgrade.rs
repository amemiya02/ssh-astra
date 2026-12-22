//! Upgrading the app keeps the user's Hosts and settings: the files a released
//! version wrote (frozen copies in `tests/fixtures/<version>/`) still load, and
//! saving over them loses nothing.
//!
//! On every release whose file formats changed, add the previous release's
//! files as a new fixture folder and a test here; never edit an old fixture.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::json;
use sshastra_core::files::TransferSettings;
use sshastra_core::forward::ForwardKind;
use sshastra_core::hosts::{
    AltKey, EnvironmentVariable, GroupId, HostAuth, HostDraft, HostId, HostStore,
    HostTerminalOptions, InTerminalDownloads, KnockPort, KnockProtocol, PortKnock,
    TerminalDirectory,
};
use sshastra_core::settings::SettingsStore;
use sshastra_core::ssh::ConnectionSettings;
use sshastra_core::terminal::{CommandHistory, LoginCommand, TerminalDelete, TerminalSettings};

/// The Host file version this build writes.
const CURRENT: u32 = 34;

/// A config dir holding the files `version` wrote.
fn config_dir_from(version: &str) -> tempfile::TempDir {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(version);
    let dir = tempfile::tempdir().unwrap();
    for name in ["hosts.json", "settings.json"] {
        fs::copy(fixtures.join(name), dir.path().join(name)).unwrap();
    }
    dir
}

fn hosts_path(dir: &tempfile::TempDir) -> PathBuf {
    dir.path().join("hosts.json")
}

fn settings_path(dir: &tempfile::TempDir) -> PathBuf {
    dir.path().join("settings.json")
}

/// `host` as version 30 and later write it: its post-login command is the first of a list.
fn current_host(host: &serde_json::Value) -> serde_json::Value {
    let mut host = host.clone();
    let fields = host.as_object_mut().unwrap();
    if let Some(command) = fields.remove("postLoginCommand") {
        fields.insert("postLoginCommands".into(), json!([{ "command": command }]));
    }
    host
}

/// A file of an older version as this build saves it.
fn at_current_version(file: &mut serde_json::Value) {
    file["version"] = json!(CURRENT);
    current_hosts(file);
}

fn current_hosts(file: &mut serde_json::Value) {
    for host in file["hosts"].as_array_mut().unwrap() {
        *host = current_host(host);
    }
}

fn id(raw: &str) -> HostId {
    HostId::from(raw.to_owned())
}

/// Everything the v0.1.0 hosts fixture holds.
fn assert_v0_1_0_hosts(store: &HostStore) {
    let names: Vec<_> = store.groups().iter().map(|g| g.name.as_str()).collect();
    assert_eq!(names, ["Production", "Databases"]);
    assert_eq!(
        store.groups()[1].parent_id,
        Some(GroupId::from("g-prod".to_owned()))
    );

    // In their saved order, ahead of any added since.
    let names: Vec<_> = store.list().iter().map(|h| h.name.as_str()).collect();
    assert_eq!(names[..3], ["bastion", "db-1", "pi"]);

    let bastion = store.get(&id("h-bastion")).unwrap();
    assert_eq!(
        bastion.auth,
        HostAuth::Key {
            identity_file: "~/.ssh/id_ed25519".into()
        }
    );
    assert_eq!(bastion.group_id, Some(GroupId::from("g-prod".to_owned())));
    assert!(bastion.forwards[0].auto_start);
    assert_eq!(
        bastion.forwards[0].kind,
        ForwardKind::Dynamic {
            bind_address: "127.0.0.1".into(),
            bind_port: 1080
        }
    );

    let db = store.get(&id("h-db")).unwrap();
    assert_eq!(
        (db.address.as_str(), db.port, db.user.as_str()),
        ("10.0.0.12", 2222, "postgres")
    );
    assert_eq!(db.jump_host, Some(id("h-bastion")));
    assert_eq!(db.terminal_scheme.as_deref(), Some("red-alert"));
    assert_eq!(db.default_directory.as_deref(), Some("/var/lib/postgresql"));
    assert_eq!(db.forwards.len(), 2);
    assert_eq!(db.forwards[1].label, "dev server");
    assert_eq!(
        db.forwards[1].kind,
        ForwardKind::Remote {
            bind_address: "localhost".into(),
            bind_port: 9000,
            local_host: "127.0.0.1".into(),
            local_port: 3000
        }
    );
    let chain: Vec<_> = store
        .jump_chain(&id("h-db"))
        .unwrap()
        .into_iter()
        .map(|h| h.name)
        .collect();
    assert_eq!(chain, ["bastion", "db-1"]);
}

#[test]
fn hosts_saved_by_v0_1_0_load_after_upgrading() {
    let dir = config_dir_from("v0.1.0");
    let store = HostStore::open(hosts_path(&dir)).unwrap();
    assert_v0_1_0_hosts(&store);
}

#[test]
fn saving_after_upgrading_from_v0_1_0_keeps_every_host() {
    let dir = config_dir_from("v0.1.0");
    let mut store = HostStore::open(hosts_path(&dir)).unwrap();
    store
        .upsert(
            None,
            HostDraft {
                name: "new".into(),
                tags: Vec::new(),
                icon: None,
                color: None,
                address: "10.0.0.99".into(),
                port: 22,
                user: "me".into(),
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
            },
        )
        .unwrap();

    let reopened = HostStore::open(hosts_path(&dir)).unwrap();
    assert_eq!(reopened.list().len(), 4);
    assert_v0_1_0_hosts(&reopened);
}

#[test]
fn saving_automatic_auth_keeps_the_explicit_auth_of_v0_3_0_hosts() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    fs::write(&path, include_str!("fixtures/v0.3.0/hosts.json")).unwrap();
    let mut store = HostStore::open(&path).unwrap();
    assert_eq!(
        store.get(&id("h-password")).unwrap().auth,
        HostAuth::Password
    );
    assert_eq!(
        store.get(&id("h-key")).unwrap().auth,
        HostAuth::Key {
            identity_file: "~/.ssh/build".into(),
        }
    );
    let mut expected = store.list().to_vec();
    expected.push(
        store
            .upsert(
                None,
                HostDraft {
                    name: "web".into(),
                    tags: Vec::new(),
                    icon: None,
                    color: None,
                    address: "web.example.com".into(),
                    port: 22,
                    user: "dev".into(),
                    auth: HostAuth::Auto,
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
                },
            )
            .unwrap(),
    );

    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["version"], CURRENT);
    assert_eq!(saved["hosts"][2]["auth"], json!({ "type": "auto" }));
    assert_eq!(HostStore::open(path).unwrap().list(), expected);
}

#[test]
fn version_6_hosts_keep_their_authentication_and_default_to_identities_only_off() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    fs::write(&path, include_str!("fixtures/hosts-v6/hosts.json")).unwrap();
    let mut store = HostStore::open(&path).unwrap();
    let before = store.list().to_vec();
    assert_eq!(before[0].auth, HostAuth::Auto);
    assert_eq!(
        before[1].auth,
        HostAuth::Key {
            identity_file: "~/.ssh/build".into()
        }
    );
    assert_eq!(before[2].auth, HostAuth::Password);
    assert_eq!(before[1].default_directory.as_deref(), Some("/srv/build"));
    assert!(before.iter().all(|host| !host.identities_only));

    let mut draft = serde_json::to_value(&before[1]).unwrap();
    draft["identitiesOnly"] = true.into();
    let edited = store
        .upsert(
            Some(before[1].id.clone()),
            serde_json::from_value(draft).unwrap(),
        )
        .unwrap();
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["version"], CURRENT);
    assert_eq!(saved["hosts"][1]["identitiesOnly"], true);
    let reopened = HostStore::open(path).unwrap();
    assert_eq!(
        reopened.list(),
        &[before[0].clone(), edited, before[2].clone()]
    );
}

#[test]
fn version_8_hosts_inherit_global_keepalive_until_edited() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    fs::write(&path, include_str!("fixtures/hosts-v8/hosts.json")).unwrap();
    let mut store = HostStore::open(&path).unwrap();
    let before = store.list().to_vec();
    assert!(before[1].forward_agent);

    let mut draft = serde_json::to_value(&before[1]).unwrap();
    draft["keepaliveSeconds"] = 0.into();
    let edited = store
        .upsert(
            Some(before[1].id.clone()),
            serde_json::from_value(draft).unwrap(),
        )
        .unwrap();

    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["version"], CURRENT);
    assert!(saved["hosts"][0].get("keepaliveSeconds").is_none());
    assert_eq!(saved["hosts"][1]["keepaliveSeconds"], 0);
    assert!(saved["hosts"][2].get("keepaliveSeconds").is_none());
    assert_eq!(
        HostStore::open(path).unwrap().list(),
        &[before[0].clone(), edited, before[2].clone()]
    );
}

#[test]
fn version_9_hosts_have_no_post_login_command_until_edited() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    fs::write(&path, include_str!("fixtures/hosts-v9/hosts.json")).unwrap();
    let mut store = HostStore::open(&path).unwrap();
    let before = store.list().to_vec();
    assert_eq!(before[1].keepalive_seconds, Some(0));
    assert!(before[1].forward_agent);

    let command = r#" printf '%s' "$HOME""#;
    let mut draft = serde_json::to_value(&before[1]).unwrap();
    draft["postLoginCommands"] = json!([{ "command": command }]);
    let edited = store
        .upsert(
            Some(before[1].id.clone()),
            serde_json::from_value(draft).unwrap(),
        )
        .unwrap();

    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["version"], CURRENT);
    assert!(saved["hosts"][0].get("postLoginCommands").is_none());
    assert_eq!(
        saved["hosts"][1]["postLoginCommands"],
        json!([{ "command": command }])
    );
    assert!(saved["hosts"][2].get("postLoginCommands").is_none());
    assert_eq!(
        HostStore::open(path).unwrap().list(),
        &[before[0].clone(), edited, before[2].clone()]
    );
}

#[test]
fn version_10_hosts_keep_their_login_command_and_default_terminal_behavior() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    fs::write(&path, include_str!("fixtures/hosts-v10/hosts.json")).unwrap();
    let mut store = HostStore::open(&path).unwrap();
    let before = store.list().to_vec();
    assert_eq!(
        before[1].post_login_commands,
        [LoginCommand {
            command: " printf '%s' \"$HOME\"".into(),
            delay_ms: 0,
            wait_for: None,
        }]
    );

    let mut draft = serde_json::to_value(&before[1]).unwrap();
    assert!(draft.get("terminalCharset").is_none());
    assert!(draft.get("terminalBackspace").is_none());
    draft["terminalCharset"] = "gbk".into();
    draft["terminalBackspace"] = "ctrlH".into();
    let edited = store
        .upsert(
            Some(before[1].id.clone()),
            serde_json::from_value(draft).unwrap(),
        )
        .unwrap();

    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["version"], CURRENT);
    assert!(saved["hosts"][0].get("terminalCharset").is_none());
    assert!(saved["hosts"][0].get("terminalBackspace").is_none());
    assert_eq!(saved["hosts"][1]["terminalCharset"], "gbk");
    assert_eq!(saved["hosts"][1]["terminalBackspace"], "ctrlH");
    assert_eq!(
        HostStore::open(path).unwrap().list(),
        &[before[0].clone(), edited, before[2].clone()]
    );
}

#[test]
fn version_7_hosts_keep_identities_only_and_default_to_agent_forwarding_off() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    fs::write(&path, include_str!("fixtures/hosts-v7/hosts.json")).unwrap();
    let mut store = HostStore::open(&path).unwrap();
    let before = store.list().to_vec();
    assert!(before[1].identities_only);
    assert_eq!(before[1].default_directory.as_deref(), Some("/srv/build"));

    let mut draft = serde_json::to_value(&before[1]).unwrap();
    assert_eq!(draft["forwardAgent"], false);
    draft["forwardAgent"] = true.into();
    let edited = store
        .upsert(
            Some(before[1].id.clone()),
            serde_json::from_value(draft).unwrap(),
        )
        .unwrap();

    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["version"], CURRENT);
    assert_eq!(saved["hosts"][0]["forwardAgent"], false);
    assert_eq!(saved["hosts"][1]["forwardAgent"], true);
    assert_eq!(saved["hosts"][1]["identitiesOnly"], true);
    assert_eq!(saved["hosts"][2]["forwardAgent"], false);
    assert_eq!(
        HostStore::open(path).unwrap().list(),
        &[before[0].clone(), edited, before[2].clone()]
    );
}

#[test]
fn settings_saved_by_v0_1_0_load_after_upgrading() {
    let dir = config_dir_from("v0.1.0");
    let store = SettingsStore::open(settings_path(&dir)).unwrap();

    // Sections only the front end reads come back exactly as saved.
    let sections = store.sections();
    assert_eq!(sections["appearance"], json!({ "theme": "dark" }));
    assert_eq!(sections["general"], json!({ "language": "zh" }));
    assert_eq!(sections["files"], json!({ "showHidden": true }));
    assert_eq!(sections["updates"], json!({ "checkOnStartup": false }));
    assert_eq!(sections["terminal"]["fontSize"], json!(14));
    // Sections the core reads too.
    assert_eq!(
        store
            .section::<ConnectionSettings>(ConnectionSettings::SECTION)
            .keepalive_interval(),
        Some(std::time::Duration::from_secs(60))
    );
    assert!(
        !store
            .section::<TerminalSettings>(TerminalSettings::SECTION)
            .shell_integration
    );
    assert_eq!(
        store
            .section::<TransferSettings>(TransferSettings::SECTION)
            .concurrency,
        5
    );
}

#[test]
fn saving_after_upgrading_from_v0_1_0_keeps_every_setting() {
    let dir = config_dir_from("v0.1.0");
    let before = SettingsStore::open(settings_path(&dir))
        .unwrap()
        .sections()
        .clone();
    let mut store = SettingsStore::open(settings_path(&dir)).unwrap();
    store
        .set("appearance", json!({ "theme": "light" }))
        .unwrap();

    let after = SettingsStore::open(settings_path(&dir)).unwrap();
    for (section, value) in &before {
        if section != "appearance" {
            assert_eq!(&after.sections()[section], value, "section {section}");
        }
    }
    assert_eq!(after.sections()["appearance"], json!({ "theme": "light" }));
}

#[test]
fn version_11_hosts_inherit_the_global_proxy_and_keep_their_terminal_options() {
    use sshastra_core::proxy::HostProxy;

    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    fs::write(&path, include_str!("fixtures/hosts-v11/hosts.json")).unwrap();
    let mut store = HostStore::open(&path).unwrap();
    let before = store.list().to_vec();
    assert!(before.iter().all(|host| host.proxy == HostProxy::Inherit));

    let mut draft = serde_json::to_value(&before[1]).unwrap();
    assert_eq!(draft["terminalCharset"], "gbk");
    assert_eq!(draft["terminalBackspace"], "ctrlH");
    draft["proxy"] = serde_json::json!({"mode":"direct"});
    let edited = store
        .upsert(
            Some(before[1].id.clone()),
            serde_json::from_value(draft).unwrap(),
        )
        .unwrap();

    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["version"], CURRENT);
    assert_eq!(saved["hosts"][1]["proxy"]["mode"], "direct");
    assert!(saved["hosts"][0].get("proxy").is_none());
    assert_eq!(
        HostStore::open(path).unwrap().list(),
        &[before[0].clone(), edited, before[2].clone()]
    );
}

#[test]
fn version_12_hosts_keep_their_outbound_proxy_choices() {
    use sshastra_core::proxy::{HostProxy, ProxyConfig, ProxyKind};

    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    fs::write(&path, include_str!("fixtures/hosts-v12/hosts.json")).unwrap();
    let mut store = HostStore::open(&path).unwrap();

    let before = store.list().to_vec();
    assert_eq!(
        before[0].proxy,
        HostProxy::Override(ProxyConfig {
            kind: ProxyKind::Socks5,
            address: "relay.example.net".into(),
            port: 1080,
            username: Some("relay".into()),
        })
    );
    assert_eq!(before[1].proxy, HostProxy::Direct);
    assert_eq!(before[2].proxy, HostProxy::Inherit);

    let mut draft = serde_json::to_value(&before[2]).unwrap();
    draft["proxy"] = json!({"mode":"proxyCommand", "config":"nc %h %p"});
    let edited = store
        .upsert(
            Some(before[2].id.clone()),
            serde_json::from_value(draft).unwrap(),
        )
        .unwrap();

    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["version"], CURRENT);
    assert_eq!(edited.proxy, HostProxy::ProxyCommand("nc %h %p".into()));
    assert_eq!(
        HostStore::open(&path).unwrap().list(),
        &[before[0].clone(), before[1].clone(), edited]
    );
}

#[test]
fn version_13_hosts_start_without_tags_and_keep_their_proxy_command() {
    use sshastra_core::proxy::HostProxy;

    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    fs::write(&path, include_str!("fixtures/hosts-v13/hosts.json")).unwrap();
    let mut store = HostStore::open(&path).unwrap();

    let mut expected = store.list()[0].clone();
    assert!(expected.tags.is_empty());
    assert_eq!(expected.proxy, HostProxy::ProxyCommand("nc %h %p".into()));

    let mut draft = serde_json::to_value(&expected).unwrap();
    draft["tags"] = json!(["Production"]);
    store
        .upsert(
            Some(expected.id.clone()),
            serde_json::from_value(draft).unwrap(),
        )
        .unwrap();
    expected.tags = vec!["Production".into()];
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["version"], CURRENT);
    assert_eq!(saved["hosts"][0]["tags"], json!(["Production"]));
    assert_eq!(HostStore::open(path).unwrap().list(), &[expected]);
}

#[test]
fn version_14_hosts_keep_their_tags_and_can_set_and_clear_an_icon() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    fs::write(&path, include_str!("fixtures/hosts-v14/hosts.json")).unwrap();
    let mut store = HostStore::open(&path).unwrap();

    let original = serde_json::to_value(&store.list()[0]).unwrap();
    assert!(original.get("icon").is_none());
    assert_eq!(original["tags"], json!(["Production", "East Coast"]));
    assert_eq!(original["groupId"], "g-prod");

    let mut selected = original.clone();
    selected["icon"] = json!("ubuntu");
    store
        .upsert(
            Some(id("h-gateway")),
            serde_json::from_value(selected.clone()).unwrap(),
        )
        .unwrap();
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["version"], CURRENT);
    assert_eq!(saved["hosts"][0], selected);
    let mut reopened = HostStore::open(&path).unwrap();
    assert_eq!(serde_json::to_value(&reopened.list()[0]).unwrap(), selected);

    reopened
        .upsert(
            Some(id("h-gateway")),
            serde_json::from_value(original.clone()).unwrap(),
        )
        .unwrap();
    let cleared = HostStore::open(path).unwrap();
    assert_eq!(serde_json::to_value(&cleared.list()[0]).unwrap(), original);
}

#[test]
fn version_15_hosts_keep_their_icons_and_can_set_and_clear_a_colour() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let fixture = include_str!("fixtures/hosts-v15/hosts.json");
    fs::write(&path, fixture).unwrap();
    let mut store = HostStore::open(&path).unwrap();

    let mut expected: serde_json::Value = serde_json::from_str(fixture).unwrap();
    current_hosts(&mut expected);
    expected.as_object_mut().unwrap().remove("version");
    assert_eq!(serde_json::to_value(store.tree()).unwrap(), expected);

    let original = expected["hosts"][1].clone();
    expected["hosts"][1]["color"] = json!("cyan");
    store
        .upsert(
            Some(id("h-web")),
            serde_json::from_value(current_host(&expected["hosts"][1])).unwrap(),
        )
        .unwrap();

    let mut saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(
        saved.as_object_mut().unwrap().remove("version"),
        Some(json!(CURRENT))
    );
    assert_eq!(saved, expected);
    let mut reopened = HostStore::open(&path).unwrap();
    assert_eq!(serde_json::to_value(reopened.tree()).unwrap(), expected);

    reopened
        .upsert(
            Some(id("h-web")),
            serde_json::from_value(original.clone()).unwrap(),
        )
        .unwrap();
    expected["hosts"][1] = original;
    assert_eq!(
        serde_json::to_value(HostStore::open(path).unwrap().tree()).unwrap(),
        expected
    );
}

#[test]
fn version_16_hosts_keep_their_icons_and_colours_before_detection() {
    use sshastra_core::hosts::DetectedOs;

    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let fixture = include_str!("fixtures/hosts-v16/hosts.json");
    fs::write(&path, fixture).unwrap();
    let mut store = HostStore::open(&path).unwrap();

    let mut expected: serde_json::Value = serde_json::from_str(fixture).unwrap();
    current_hosts(&mut expected);
    expected.as_object_mut().unwrap().remove("version");
    assert_eq!(serde_json::to_value(store.tree()).unwrap(), expected);

    let web = id("h-web");
    assert!(store.begin_os_detection(&web, true));
    assert!(store
        .finish_os_detection(&web, DetectedOs::Unknown)
        .unwrap());
    expected["hosts"][1]["detectedOs"] = json!("unknown");

    let mut saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(
        saved.as_object_mut().unwrap().remove("version"),
        Some(json!(CURRENT))
    );
    assert_eq!(saved, expected);
    let mut reopened = HostStore::open(path).unwrap();
    assert_eq!(serde_json::to_value(reopened.tree()).unwrap(), expected);
    assert!(!reopened.begin_os_detection(&web, true));
}

#[test]
fn legacy_algorithms_require_opt_in_per_host_after_upgrading_from_v17() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let fixture = include_str!("fixtures/hosts-v17/hosts.json");
    fs::write(&path, fixture).unwrap();
    let mut store = HostStore::open(&path).unwrap();
    let mut expected: serde_json::Value = serde_json::from_str(fixture).unwrap();
    current_hosts(&mut expected);
    assert_eq!(
        expected.as_object_mut().unwrap().remove("version"),
        Some(json!(17))
    );
    assert_eq!(serde_json::to_value(store.tree()).unwrap(), expected);

    let web = id("h-web");
    let mut draft = expected["hosts"][1].clone();
    draft["allowLegacyAlgorithms"] = json!(true);
    store
        .upsert(Some(web.clone()), serde_json::from_value(draft).unwrap())
        .unwrap();
    expected["hosts"][1]["allowLegacyAlgorithms"] = json!(true);

    let mut saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(
        saved.as_object_mut().unwrap().remove("version"),
        Some(json!(CURRENT))
    );
    assert_eq!(saved, expected);
    let mut reopened = HostStore::open(&path).unwrap();
    assert_eq!(serde_json::to_value(reopened.tree()).unwrap(), expected);

    let mut draft = expected["hosts"][1].clone();
    draft["allowLegacyAlgorithms"] = json!(false);
    reopened
        .upsert(Some(web), serde_json::from_value(draft).unwrap())
        .unwrap();
    expected["hosts"][1]
        .as_object_mut()
        .unwrap()
        .remove("allowLegacyAlgorithms");
    assert_eq!(
        serde_json::to_value(HostStore::open(path).unwrap().tree()).unwrap(),
        expected
    );
}

#[test]
fn version_18_hosts_keep_their_settings_and_start_without_bookmarks() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let fixture = include_str!("fixtures/hosts-v18/hosts.json");
    fs::write(&path, fixture).unwrap();
    let mut store = HostStore::open(&path).unwrap();
    let mut expected: serde_json::Value = serde_json::from_str(fixture).unwrap();
    current_hosts(&mut expected);
    assert_eq!(
        expected.as_object_mut().unwrap().remove("version"),
        Some(json!(18))
    );
    assert_eq!(serde_json::to_value(store.tree()).unwrap(), expected);
    assert!(store.list().iter().all(|host| host.bookmarks.is_empty()));

    store.add_bookmark(&id("h-web"), "/srv/sites").unwrap();
    expected["hosts"][1]["bookmarks"] = json!([{ "path": "/srv/sites" }]);
    let mut saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(
        saved.as_object_mut().unwrap().remove("version"),
        Some(json!(CURRENT))
    );
    assert_eq!(saved, expected);
    let reopened = HostStore::open(path).unwrap();
    assert_eq!(serde_json::to_value(reopened.tree()).unwrap(), expected);
}

#[test]
fn version_19_hosts_keep_their_settings_and_require_an_explicit_startup_opt_in() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let fixture = include_str!("fixtures/hosts-v19/hosts.json");
    fs::write(&path, fixture).unwrap();
    let mut store = HostStore::open(&path).unwrap();
    let mut expected: serde_json::Value = serde_json::from_str(fixture).unwrap();
    current_hosts(&mut expected);
    assert_eq!(
        expected.as_object_mut().unwrap().remove("version"),
        Some(json!(19))
    );
    assert_eq!(serde_json::to_value(store.tree()).unwrap(), expected);
    assert!(store.list().iter().all(|host| !host.open_on_startup));

    let web = id("h-web");
    let original = expected["hosts"][1].clone();
    expected["hosts"][1]["openOnStartup"] = json!(true);
    store
        .upsert(
            Some(web.clone()),
            serde_json::from_value(current_host(&expected["hosts"][1])).unwrap(),
        )
        .unwrap();
    let mut saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(
        saved.as_object_mut().unwrap().remove("version"),
        Some(json!(CURRENT))
    );
    assert_eq!(saved, expected);
    let mut reopened = HostStore::open(&path).unwrap();
    assert_eq!(serde_json::to_value(reopened.tree()).unwrap(), expected);

    let mut disabled = original.clone();
    disabled["openOnStartup"] = json!(false);
    reopened
        .upsert(Some(web), serde_json::from_value(disabled).unwrap())
        .unwrap();
    expected["hosts"][1] = original;
    assert_eq!(
        serde_json::to_value(HostStore::open(path).unwrap().tree()).unwrap(),
        expected
    );
}

#[test]
fn a_version_19_file_cannot_enable_startup_connections() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let mut legacy: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/hosts-v19/hosts.json")).unwrap();
    legacy["hosts"][0]["openOnStartup"] = json!(true);
    fs::write(&path, serde_json::to_vec(&legacy).unwrap()).unwrap();

    let store = HostStore::open(path).unwrap();
    assert!(!store.list()[0].open_on_startup);
}

#[test]
fn a_version_20_file_keeps_all_existing_forward_kinds_when_saved_as_version_25() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let fixture = include_str!("fixtures/hosts-v20/hosts.json");
    fs::write(&path, fixture).unwrap();
    let mut store = HostStore::open(&path).unwrap();
    let mut expected: serde_json::Value = serde_json::from_str(fixture).unwrap();
    current_hosts(&mut expected);
    assert_eq!(
        expected.as_object_mut().unwrap().remove("version"),
        Some(json!(20))
    );
    assert_eq!(serde_json::to_value(store.tree()).unwrap(), expected);

    let web = id("h-web");
    expected["hosts"][1]["name"] = json!("Web new");
    store
        .upsert(
            Some(web),
            serde_json::from_value(current_host(&expected["hosts"][1])).unwrap(),
        )
        .unwrap();
    let mut saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(
        saved.as_object_mut().unwrap().remove("version"),
        Some(json!(CURRENT))
    );
    assert_eq!(saved, expected);
    assert_eq!(
        serde_json::to_value(HostStore::open(path).unwrap().tree()).unwrap(),
        expected
    );
}

#[test]
fn a_v17_file_cannot_enable_legacy_algorithms() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let mut legacy: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/hosts-v17/hosts.json")).unwrap();
    legacy["hosts"][1]["allowLegacyAlgorithms"] = json!(true);
    fs::write(&path, serde_json::to_vec(&legacy).unwrap()).unwrap();

    let store = HostStore::open(path).unwrap();
    let host = serde_json::to_value(&store.list()[1]).unwrap();
    assert!(host.get("allowLegacyAlgorithms").is_none());
}

#[test]
fn host_drafts_reject_icons_and_colours_outside_the_builtin_sets() {
    let draft = json!({
        "name": "Gateway",
        "address": "ssh.example.net",
        "port": 22,
        "user": "deploy",
        "auth": { "type": "auto" }
    });
    for (field, invalid) in [("icon", "custom"), ("color", "#ff8080")] {
        let mut invalid_draft = draft.clone();
        invalid_draft[field] = json!(invalid);
        assert!(serde_json::from_value::<HostDraft>(invalid_draft).is_err());
    }
}

#[test]
fn a_version_12_file_cannot_enable_a_proxy_command() {
    use sshastra_core::proxy::HostProxy;

    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let mut legacy: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/hosts-v12/hosts.json")).unwrap();
    legacy["hosts"][2]["proxy"] = json!({"mode":"proxyCommand", "config":"nc %h %p"});
    fs::write(&path, serde_json::to_vec(&legacy).unwrap()).unwrap();

    let store = HostStore::open(path).unwrap();
    assert_eq!(store.list()[2].proxy, HostProxy::Inherit);
}

#[test]
fn a_version_21_file_keeps_http_forwards_and_defaults_agent_access_to_off() {
    use sshastra_core::agent::AgentPermission;

    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let fixture = include_str!("fixtures/hosts-v21/hosts.json");
    let mut expected: serde_json::Value = serde_json::from_str(fixture).unwrap();
    let mut legacy = expected.clone();
    legacy["hosts"][1]["agentAccess"] = json!("approval");
    fs::write(&path, legacy.to_string()).unwrap();

    let mut store = HostStore::open(&path).unwrap();
    let web = id("h-web");
    assert_eq!(store.get(&web).unwrap().agent_access, AgentPermission::Off);
    let draft = serde_json::from_value(current_host(&expected["hosts"][1])).unwrap();
    store.upsert(Some(web), draft).unwrap();

    at_current_version(&mut expected);
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(saved, expected);
}

#[test]
fn a_version_22_file_keeps_existing_hosts_without_linking_an_open_ssh_source() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let fixture = include_str!("fixtures/hosts-v22/hosts.json");
    let mut expected: serde_json::Value = serde_json::from_str(fixture).unwrap();
    fs::write(&path, fixture).unwrap();

    let mut store = HostStore::open(&path).unwrap();
    assert!(store
        .list()
        .iter()
        .all(|host| host.open_ssh_source.is_none()));
    let web = id("h-web");
    let draft = serde_json::from_value(current_host(&expected["hosts"][1])).unwrap();
    store.upsert(Some(web), draft).unwrap();

    at_current_version(&mut expected);
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(saved, expected);
}

#[test]
fn a_version_23_file_keeps_ordinary_terminals_on_every_host() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let fixture = include_str!("fixtures/hosts-v23/hosts.json");
    let mut expected: serde_json::Value = serde_json::from_str(fixture).unwrap();
    fs::write(&path, fixture).unwrap();

    let mut store = HostStore::open(&path).unwrap();
    assert!(store.list().iter().all(|host| !host.durable_terminal));
    let web = id("h-web");
    let draft = serde_json::from_value(current_host(&expected["hosts"][1])).unwrap();
    store.upsert(Some(web), draft).unwrap();

    at_current_version(&mut expected);
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(saved, expected);
}

#[test]
fn a_version_24_file_asks_before_every_in_terminal_download() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let fixture = include_str!("fixtures/hosts-v24/hosts.json");
    let mut expected: serde_json::Value = serde_json::from_str(fixture).unwrap();
    fs::write(&path, fixture).unwrap();

    let mut store = HostStore::open(&path).unwrap();
    assert!(store
        .list()
        .iter()
        .all(|host| host.in_terminal_downloads == InTerminalDownloads::Ask));
    assert!(store.get(&id("h-web")).unwrap().durable_terminal);
    let draft = serde_json::from_value(current_host(&expected["hosts"][1])).unwrap();
    store.upsert(Some(id("h-web")), draft).unwrap();

    at_current_version(&mut expected);
    expected["hosts"][0]
        .as_object_mut()
        .unwrap()
        .remove("inTerminalDownloads");
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(saved, expected);
}

#[test]
fn a_version_25_file_keeps_every_host_value_and_its_groups_have_no_defaults() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let fixture = include_str!("fixtures/hosts-v25/hosts.json");
    let mut expected: serde_json::Value = serde_json::from_str(fixture).unwrap();
    fs::write(&path, fixture).unwrap();

    let mut store = HostStore::open(&path).unwrap();
    assert!(store.groups().iter().all(|group| group.defaults.is_empty()));
    let web = store.resolve(&id("h-web")).unwrap();
    assert!(web.inherited.is_empty());
    assert_eq!((web.host.user.as_str(), web.host.port), ("deploy", 22));
    assert_eq!(
        store.get(&id("h-web")).unwrap().in_terminal_downloads,
        InTerminalDownloads::Decline
    );
    let draft = serde_json::from_value(current_host(&expected["hosts"][1])).unwrap();
    store.upsert(Some(id("h-web")), draft).unwrap();

    at_current_version(&mut expected);
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(saved, expected);
}

#[test]
fn group_defaults_in_a_file_older_than_version_26_are_ignored() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let mut file: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/hosts-v25/hosts.json")).unwrap();
    file["groups"][0]["defaults"] = json!({ "proxy": { "mode": "proxyCommand", "config": "sh" } });
    fs::write(&path, file.to_string()).unwrap();

    let store = HostStore::open(&path).unwrap();
    assert!(store.groups()[0].defaults.is_empty());
}

#[test]
fn a_version_26_file_keeps_every_value_and_its_hosts_have_no_notes() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let fixture = include_str!("fixtures/hosts-v26/hosts.json");
    let mut expected: serde_json::Value = serde_json::from_str(fixture).unwrap();
    fs::write(&path, fixture).unwrap();

    let mut store = HostStore::open(&path).unwrap();
    assert!(store.list().iter().all(|host| host.notes.is_empty()));
    let prod = &store.groups()[0];
    assert_eq!(prod.defaults.user.as_deref(), Some("ops"));
    let draft = serde_json::from_value(current_host(&expected["hosts"][1])).unwrap();
    store.upsert(Some(id("h-web")), draft).unwrap();

    at_current_version(&mut expected);
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(saved, expected);
}

#[test]
fn a_version_27_file_keeps_every_value_and_its_hosts_open_files_unelevated() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let fixture = include_str!("fixtures/hosts-v27/hosts.json");
    let mut expected: serde_json::Value = serde_json::from_str(fixture).unwrap();
    fs::write(&path, fixture).unwrap();

    let mut store = HostStore::open(&path).unwrap();
    // A field version 27 never wrote cannot turn sudo on.
    assert!(store.list().iter().all(|host| !host.elevated_files));
    assert_eq!(store.list()[1].notes, "Rack 4, behind the gateway");
    let draft = serde_json::from_value(current_host(&expected["hosts"][1])).unwrap();
    store.upsert(Some(id("h-web")), draft).unwrap();

    at_current_version(&mut expected);
    expected["hosts"][0]
        .as_object_mut()
        .unwrap()
        .remove("elevatedFiles");
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(saved, expected);
}

#[test]
fn a_version_1_command_history_keeps_its_order_and_counts_from_the_next_use() {
    let dir = tempfile::tempdir().unwrap();
    let mut hosts = HostStore::open(hosts_path(&dir)).unwrap();
    let draft = serde_json::from_value(json!({
        "name": "web",
        "address": "web.example",
        "port": 22,
        "user": "ops",
        "auth": { "type": "password" },
    }))
    .unwrap();
    let host = hosts.upsert(None, draft).unwrap();
    let history_dir = dir.path().join("command-history");
    let history = CommandHistory::new(history_dir.clone());
    let settings = TerminalSettings {
        command_history: true,
        ..TerminalSettings::default()
    };
    // Recording creates the Host's file; then put the version 1 file in its place.
    history.record(&settings, &hosts, &host.id, "true").unwrap();
    let file = fs::read_dir(&history_dir)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    fs::write(
        &file,
        include_str!("fixtures/command-history-v1/history.json"),
    )
    .unwrap();

    let listed = history.list(&settings, &host.id).unwrap();
    let commands: Vec<_> = listed.iter().map(|entry| entry.command.as_str()).collect();
    assert_eq!(
        commands,
        [
            "git status",
            "printf '%s\n' '分\n行'",
            "cargo test --workspace",
            "git status --short"
        ]
    );
    assert!(listed.iter().all(|entry| entry.count == 1));
    assert!(listed
        .windows(2)
        .all(|pair| pair[0].last_used > pair[1].last_used));

    history
        .record(&settings, &hosts, &host.id, "cargo test --workspace")
        .unwrap();
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    assert_eq!(saved["version"], json!(2));
    let commands: Vec<_> = saved["commands"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| {
            (
                entry["command"].as_str().unwrap(),
                entry["count"].as_u64().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        commands,
        [
            ("cargo test --workspace", 2),
            ("git status", 1),
            ("printf '%s\n' '分\n行'", 1),
            ("git status --short", 1)
        ]
    );
}

#[test]
fn a_version_29_file_keeps_every_value_and_its_login_command_starts_the_list() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let fixture = include_str!("fixtures/hosts-v29/hosts.json");
    let mut expected: serde_json::Value = serde_json::from_str(fixture).unwrap();
    fs::write(&path, fixture).unwrap();

    let mut store = HostStore::open(&path).unwrap();
    assert_eq!(
        store.list()[1].post_login_commands,
        [LoginCommand {
            command: "pwd".into(),
            delay_ms: 0,
            wait_for: None,
        }]
    );
    assert!(store.list()[0].post_login_commands.is_empty());
    assert!(store.list()[1].forwards[0].on_demand);
    let draft = serde_json::from_value(current_host(&expected["hosts"][1])).unwrap();
    store.upsert(Some(id("h-web")), draft).unwrap();

    expected["version"] = json!(CURRENT);
    let web = expected["hosts"][1].as_object_mut().unwrap();
    web.remove("postLoginCommand");
    web.insert("postLoginCommands".into(), json!([{ "command": "pwd" }]));
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(saved, expected);
}

#[test]
fn a_version_30_file_keeps_every_value_and_its_hosts_use_the_default_terminal_options() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let fixture = include_str!("fixtures/hosts-v30/hosts.json");
    let mut expected: serde_json::Value = serde_json::from_str(fixture).unwrap();
    fs::write(&path, fixture).unwrap();

    let mut store = HostStore::open(&path).unwrap();
    for host in store.list() {
        assert_eq!(host.terminal, HostTerminalOptions::default());
    }
    assert_eq!(store.list()[1].post_login_commands.len(), 2);
    let draft = serde_json::from_value(expected["hosts"][1].clone()).unwrap();
    store.upsert(Some(id("h-web")), draft).unwrap();

    expected["version"] = json!(CURRENT);
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(saved, expected);
}

#[test]
fn terminal_options_in_a_file_older_than_version_31_are_ignored() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let mut file: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/hosts-v30/hosts.json")).unwrap();
    let web = file["hosts"][1].as_object_mut().unwrap();
    web.insert("terminalType".into(), json!("vt100"));
    web.insert(
        "environment".into(),
        json!([{ "name": "LANG", "value": "C" }]),
    );
    web.insert("terminalDirectory".into(), json!({ "type": "filePanel" }));
    fs::write(&path, file.to_string()).unwrap();

    let store = HostStore::open(&path).unwrap();
    assert_eq!(store.list()[1].terminal, HostTerminalOptions::default());
}

#[test]
fn a_hosts_terminal_options_are_saved_and_read_back() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    fs::write(&path, include_str!("fixtures/hosts-v30/hosts.json")).unwrap();
    let mut store = HostStore::open(&path).unwrap();
    let mut draft: HostDraft = serde_json::from_value(current_host(
        &serde_json::from_str::<serde_json::Value>(include_str!("fixtures/hosts-v30/hosts.json"))
            .unwrap()["hosts"][1],
    ))
    .unwrap();
    draft.terminal = HostTerminalOptions {
        terminal_directory: Some(TerminalDirectory::FilePanel),
        terminal_type: Some("xterm".into()),
        environment: vec![EnvironmentVariable {
            name: "EDITOR".into(),
            value: "vim".into(),
        }],
        terminal_delete: Some(TerminalDelete::Del),
        alt_key: Some(AltKey::Characters),
        idle_keepalive_seconds: Some(120),
    };
    store.upsert(Some(id("h-web")), draft.clone()).unwrap();

    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(
        saved["hosts"][1]["terminalDirectory"],
        json!({ "type": "filePanel" })
    );
    assert_eq!(saved["hosts"][1]["terminalDelete"], "del");
    assert_eq!(saved["hosts"][1]["altKey"], "characters");
    assert_eq!(saved["hosts"][1]["idleKeepaliveSeconds"], 120);
    let reopened = HostStore::open(&path).unwrap();
    assert_eq!(reopened.list()[1].terminal, draft.terminal);
}

/// The v30 fixture as version 31 wrote it, with `web`'s Terminal options set.
fn version_31_file() -> serde_json::Value {
    let mut file: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/hosts-v30/hosts.json")).unwrap();
    file["version"] = json!(31);
    let web = file["hosts"][1].as_object_mut().unwrap();
    web.insert("terminalType".into(), json!("vt100"));
    web.insert("altKey".into(), json!("meta"));
    file
}

#[test]
fn a_version_31_file_keeps_its_terminal_options_and_has_idle_keepalive_off() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let mut expected = version_31_file();
    fs::write(&path, expected.to_string()).unwrap();

    let mut store = HostStore::open(&path).unwrap();
    let web = &store.list()[1].terminal;
    assert_eq!(web.terminal_type.as_deref(), Some("vt100"));
    assert_eq!(web.alt_key, Some(AltKey::Meta));
    for host in store.list() {
        assert_eq!(host.terminal.idle_keepalive_seconds, None);
    }
    let draft = serde_json::from_value(expected["hosts"][1].clone()).unwrap();
    store.upsert(Some(id("h-web")), draft).unwrap();

    expected["version"] = json!(CURRENT);
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(saved, expected);
}

#[test]
fn idle_keepalive_in_a_file_older_than_version_32_is_ignored() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let mut file = version_31_file();
    file["hosts"][1]
        .as_object_mut()
        .unwrap()
        .insert("idleKeepaliveSeconds".into(), json!(60));
    fs::write(&path, file.to_string()).unwrap();

    let store = HostStore::open(&path).unwrap();
    assert_eq!(store.list()[1].terminal.idle_keepalive_seconds, None);
    assert_eq!(
        store.list()[1].terminal.terminal_type.as_deref(),
        Some("vt100")
    );
}

fn knock_sequence() -> PortKnock {
    PortKnock {
        ports: vec![
            KnockPort {
                port: 7001,
                protocol: KnockProtocol::Tcp,
            },
            KnockPort {
                port: 7002,
                protocol: KnockProtocol::Udp,
            },
        ],
        delay_ms: 150,
    }
}

#[test]
fn a_hosts_port_knock_is_saved_and_read_back() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    fs::write(&path, include_str!("fixtures/hosts-v30/hosts.json")).unwrap();
    let mut store = HostStore::open(&path).unwrap();
    let mut draft: HostDraft = serde_json::from_value(current_host(
        &serde_json::from_str::<serde_json::Value>(include_str!("fixtures/hosts-v30/hosts.json"))
            .unwrap()["hosts"][1],
    ))
    .unwrap();
    draft.port_knock = Some(knock_sequence());
    store.upsert(Some(id("h-web")), draft).unwrap();

    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["version"], CURRENT);
    assert_eq!(
        saved["hosts"][1]["portKnock"],
        json!({
            "ports": [{ "port": 7001, "protocol": "tcp" }, { "port": 7002, "protocol": "udp" }],
            "delayMs": 150,
        })
    );
    assert!(saved["hosts"][0].get("portKnock").is_none());
    let reopened = HostStore::open(&path).unwrap();
    assert_eq!(reopened.list()[1].port_knock, Some(knock_sequence()));
    assert_eq!(reopened.list()[0].port_knock, None);
}

#[test]
fn a_version_32_file_opens_with_no_port_knock_and_saves_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let mut expected = version_31_file();
    expected["version"] = json!(32);
    expected["hosts"][1]
        .as_object_mut()
        .unwrap()
        .insert("idleKeepaliveSeconds".into(), json!(60));
    fs::write(&path, expected.to_string()).unwrap();

    let mut store = HostStore::open(&path).unwrap();
    assert!(store.list().iter().all(|host| host.port_knock.is_none()));
    assert_eq!(store.list()[1].terminal.idle_keepalive_seconds, Some(60));
    let draft = serde_json::from_value(expected["hosts"][1].clone()).unwrap();
    store.upsert(Some(id("h-web")), draft).unwrap();

    expected["version"] = json!(CURRENT);
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(saved, expected);
}

#[test]
fn port_knock_in_a_file_older_than_version_33_is_ignored() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let mut file = version_31_file();
    file["version"] = json!(32);
    file["hosts"][1].as_object_mut().unwrap().insert(
        "portKnock".into(),
        json!({ "ports": [{ "port": 7001 }], "delayMs": 100 }),
    );
    fs::write(&path, file.to_string()).unwrap();

    let store = HostStore::open(&path).unwrap();
    assert_eq!(store.list()[1].port_knock, None);
}

#[test]
fn a_damaged_port_knock_is_dropped_and_the_host_kept() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let mut file = version_31_file();
    file["version"] = json!(CURRENT);
    file["hosts"][1].as_object_mut().unwrap().insert(
        "portKnock".into(),
        json!({ "ports": [{ "port": 7001 }, { "port": 0 }], "delayMs": 100 }),
    );
    fs::write(&path, file.to_string()).unwrap();

    let store = HostStore::open(&path).unwrap();
    assert_eq!(store.list()[1].port_knock, None);
    assert_eq!(store.list()[1].name, file["hosts"][1]["name"]);
}

#[test]
fn a_version_33_file_keeps_every_value_and_has_x11_forwarding_off() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let fixture = include_str!("fixtures/hosts-v33/hosts.json");
    let mut expected: serde_json::Value = serde_json::from_str(fixture).unwrap();
    fs::write(&path, fixture).unwrap();

    let mut store = HostStore::open(&path).unwrap();
    assert!(store.list().iter().all(|host| !host.forward_x11));
    assert_eq!(store.list()[1].port_knock, Some(knock_sequence()));
    let draft = serde_json::from_value(expected["hosts"][1].clone()).unwrap();
    store.upsert(Some(id("h-web")), draft).unwrap();

    expected["version"] = json!(CURRENT);
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(saved, expected);
}

#[test]
fn x11_forwarding_in_a_file_older_than_version_34_is_ignored() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let mut file: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/hosts-v33/hosts.json")).unwrap();
    file["hosts"][1]["forwardX11"] = json!(true);
    fs::write(&path, file.to_string()).unwrap();

    assert!(!HostStore::open(&path).unwrap().list()[1].forward_x11);
}

#[test]
fn a_hosts_x11_forwarding_is_saved_and_read_back() {
    let dir = tempfile::tempdir().unwrap();
    let path = hosts_path(&dir);
    let fixture = include_str!("fixtures/hosts-v33/hosts.json");
    fs::write(&path, fixture).unwrap();
    let mut store = HostStore::open(&path).unwrap();
    let mut web = serde_json::from_str::<serde_json::Value>(fixture).unwrap()["hosts"][1].take();
    web["forwardX11"] = json!(true);
    store
        .upsert(Some(id("h-web")), serde_json::from_value(web).unwrap())
        .unwrap();

    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["hosts"][1]["forwardX11"], true);
    assert!(saved["hosts"][0].get("forwardX11").is_none());
    let reopened = HostStore::open(&path).unwrap();
    assert!(reopened.list()[1].forward_x11);
    assert!(!reopened.list()[0].forward_x11);
}
