use std::path::Path;

use sshastra_core::forward::{ForwardDraft, ForwardKind};
use sshastra_core::host_import::{parse_electerm, ImportProblem};
use sshastra_core::hosts::HostStore;

const BOOKMARKS: &[u8] = include_bytes!("fixtures/electerm-bookmarks.json");

#[test]
fn maps_the_key_file_agent_forwarding_proxy_command_and_tunnels() {
    let parsed = parse_electerm(BOOKMARKS, "local");
    let build = &parsed.hosts[1];
    assert_eq!(
        build.identity_file.as_deref(),
        Some(Path::new("~/.ssh/build.key"))
    );
    assert!(build.forward_agent);
    assert_eq!(
        build.proxy_command.as_deref(),
        Some("cloudflared access ssh --hostname %h")
    );
    assert_eq!(
        build.forwards,
        [
            ForwardDraft {
                label: "Database".into(),
                auto_start: true,
                on_demand: false,
                kind: ForwardKind::Local {
                    bind_address: "127.0.0.1".into(),
                    bind_port: 15432,
                    remote_host: "db.internal".into(),
                    remote_port: 5432,
                },
            },
            ForwardDraft {
                label: String::new(),
                auto_start: true,
                on_demand: false,
                kind: ForwardKind::Remote {
                    bind_address: "127.0.0.1".into(),
                    bind_port: 9000,
                    local_host: "127.0.0.1".into(),
                    local_port: 3000,
                },
            },
            ForwardDraft {
                label: String::new(),
                auto_start: true,
                on_demand: false,
                kind: ForwardKind::Dynamic {
                    bind_address: "127.0.0.1".into(),
                    bind_port: 1080,
                },
            },
        ]
    );

    let direct = &parsed.hosts[0];
    assert!(direct.identity_file.is_none() && !direct.forward_agent);
    assert!(direct.proxy_command.is_none() && direct.forwards.is_empty());
    assert!(parsed.hosts.iter().all(|host| host.jump_host.is_none()));
}

#[test]
fn reports_what_it_could_not_map_on_the_host_or_as_left_out() {
    let parsed = parse_electerm(BOOKMARKS, "local");
    let issue_hosts = parsed.issue_hosts();
    let issues: Vec<_> = parsed
        .issues
        .iter()
        .zip(&issue_hosts)
        .map(|(issue, host)| (issue.entry.as_str(), issue.dropped, *host, &issue.problem))
        .collect();
    let gateway = |problem| ("Gateway", false, Some(2), problem);
    assert_eq!(
        issues,
        [
            (
                "Direct",
                false,
                Some(0),
                &ImportProblem::ElectermCredentials
            ),
            (
                "Build server",
                false,
                Some(1),
                &ImportProblem::ElectermCredentials
            ),
            gateway(&ImportProblem::ElectermCredentials),
            gateway(&ImportProblem::ElectermDefaultUser),
            gateway(&ImportProblem::ElectermKeyPath),
            gateway(&ImportProblem::ElectermUnsupportedTunnel),
            gateway(&ImportProblem::ElectermUnsupportedSettings {
                settings: "connectionHoppings, proxy, quickCommands, startDirectory".into()
            }),
            (
                "Switch",
                true,
                None,
                &ImportProblem::ElectermUnsupportedSession
            ),
            (
                "Dashboard",
                true,
                None,
                &ImportProblem::ElectermUnsupportedSession
            ),
            (
                "Wrong port",
                true,
                None,
                &ImportProblem::ElectermInvalidPort
            ),
            (
                "Blank group",
                true,
                None,
                &ImportProblem::ElectermInvalidGroup
            ),
            ("No address", true, None, &ImportProblem::ElectermSession),
        ]
    );
}

#[test]
fn maps_ssh_bookmarks_addresses_users_ports_and_groups() {
    let parsed = parse_electerm(BOOKMARKS, "local");
    let summary: Vec<_> = parsed
        .hosts
        .iter()
        .map(|host| {
            (
                host.name.as_str(),
                host.address.as_str(),
                host.port,
                host.user.as_str(),
                host.group_path.clone(),
            )
        })
        .collect();
    assert_eq!(
        summary,
        [
            ("Direct", "direct.example.test", 22, "ops", vec![]),
            (
                "Build server",
                "build.example.test",
                2202,
                "builder",
                vec!["Work".to_owned(), "Production".to_owned()]
            ),
            (
                "Gateway",
                "2001:db8::16",
                22,
                "local",
                vec!["Work".to_owned()]
            ),
        ],
        "{:?}",
        parsed.issues
    );
}

#[test]
fn never_carries_the_saved_passwords_or_keys() {
    let parsed = parse_electerm(BOOKMARKS, "local");
    for secret in ["ELECTERM_TEST_SECRET_", "ELECTERMTESTKEY"] {
        assert!(!format!("{parsed:?}").contains(secret), "{secret}");
    }

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("hosts.json");
    let mut store = HostStore::open(&path).unwrap();
    let report = store.import_config(parsed).unwrap();
    assert_eq!(report.imported, ["Direct", "Build server", "Gateway"]);
    let report = serde_json::to_string(&report).unwrap();
    let saved = std::fs::read_to_string(&path).unwrap();
    for secret in ["ELECTERM_TEST_SECRET_", "ELECTERMTESTKEY"] {
        assert!(!report.contains(secret), "{secret}");
        assert!(!saved.contains(secret), "{secret}");
    }
    assert!(saved.contains("build.example.test"));
}

#[test]
fn imported_groups_nest_as_written() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = HostStore::open(dir.path().join("hosts.json")).unwrap();
    store
        .import_config(parse_electerm(BOOKMARKS, "local"))
        .unwrap();
    let tree = store.tree();
    let names: Vec<_> = tree
        .groups
        .iter()
        .map(|group| {
            let parent = group
                .parent_id
                .as_ref()
                .and_then(|id| tree.groups.iter().find(|other| &other.id == id))
                .map(|parent| parent.name.as_str());
            (group.name.as_str(), parent)
        })
        .collect();
    assert_eq!(names, [("Work", None), ("Production", Some("Work"))]);
}

#[test]
fn reads_a_bare_bookmark_list_with_a_byte_order_mark() {
    let text = "\u{feff}[{\"host\":\"db.example.test\",\"port\":\"2222\",\"username\":\"ops\"}]";
    let parsed = parse_electerm(text.as_bytes(), "local");
    assert!(parsed.issues.is_empty(), "{:?}", parsed.issues);
    assert_eq!(parsed.hosts[0].name, "db.example.test");
    assert_eq!(parsed.hosts[0].port, 2222);
    assert!(parsed.hosts[0].group_path.is_empty());
}

#[test]
fn a_loop_of_groups_is_cut_where_it_closes() {
    let text = r#"{"bookmarkGroups":[
        {"id":"a","title":"A","bookmarkIds":["web"],"bookmarkGroupIds":["b"]},
        {"id":"b","title":"B","bookmarkIds":[],"bookmarkGroupIds":["a"]}
    ],"bookmarks":[{"id":"web","type":"ssh","host":"web.example.test","username":"ops"}]}"#;
    let parsed = parse_electerm(text.as_bytes(), "local");
    assert_eq!(parsed.hosts[0].group_path, ["B", "A"]);
}

#[test]
fn a_file_that_is_not_a_bookmarks_export_is_one_issue() {
    for bytes in [
        &b"not json"[..],
        b"{\"bookmarkGroups\":[]}",
        b"{\"bookmarks\":{}}",
        b"\"bookmarks\"",
    ] {
        let parsed = parse_electerm(bytes, "local");
        assert!(parsed.hosts.is_empty());
        assert_eq!(parsed.issues.len(), 1, "{:?}", parsed.issues);
        assert!(parsed.issues[0].dropped);
        assert_eq!(parsed.issues[0].problem, ImportProblem::ElectermFile);
    }
    let parsed = parse_electerm(
        b"{\"bookmarks\":[\"web\", {\"title\":\"Nothing\"}]}",
        "local",
    );
    assert!(parsed.hosts.is_empty());
    let problems: Vec<_> = parsed.issues.iter().map(|issue| &issue.problem).collect();
    assert_eq!(
        problems,
        [
            &ImportProblem::ElectermSession,
            &ImportProblem::ElectermSession
        ]
    );
}

#[test]
fn reads_gbk_names() {
    let parsed = parse_electerm(
        b"{\"bookmarkGroups\":[{\"id\":\"g\",\"title\":\"\xb9\xa4\xd7\xf7\",\"bookmarkIds\":[\"b\"]}],\"bookmarks\":[{\"id\":\"b\",\"title\":\"\xb2\xe2\xca\xd4\",\"host\":\"db.example.test\",\"username\":\"ops\"}]}",
        "local",
    );
    assert_eq!(parsed.hosts[0].name, "测试");
    assert_eq!(parsed.hosts[0].group_path, ["工作"]);
}

#[test]
fn a_tunnel_on_port_zero_listens_on_an_automatic_port_but_never_targets_one() {
    let bookmarks = br#"{"bookmarks": [{
        "id": "bm", "type": "ssh", "title": "Auto", "host": "auto.example.test", "port": 22,
        "username": "ops",
        "sshTunnels": [
            { "sshTunnel": "forwardLocalToRemote", "sshTunnelLocalPort": 0,
              "sshTunnelRemoteHost": "db", "sshTunnelRemotePort": 5432 },
            { "sshTunnel": "forwardRemoteToLocal", "sshTunnelRemotePort": "0",
              "sshTunnelLocalHost": "127.0.0.1", "sshTunnelLocalPort": 3000 },
            { "sshTunnel": "dynamicForward", "sshTunnelLocalPort": 0 },
            { "sshTunnel": "forwardLocalToRemote", "sshTunnelLocalPort": 8080,
              "sshTunnelRemoteHost": "web", "sshTunnelRemotePort": 0 }
        ]
    }]}"#;

    let parsed = parse_electerm(bookmarks, "local");

    let kinds: Vec<_> = parsed.hosts[0].forwards.iter().map(|f| &f.kind).collect();
    assert_eq!(
        kinds,
        [
            &ForwardKind::Local {
                bind_address: "127.0.0.1".into(),
                bind_port: 0,
                remote_host: "db".into(),
                remote_port: 5432,
            },
            &ForwardKind::Remote {
                bind_address: "127.0.0.1".into(),
                bind_port: 0,
                local_host: "127.0.0.1".into(),
                local_port: 3000,
            },
            &ForwardKind::Dynamic {
                bind_address: "127.0.0.1".into(),
                bind_port: 0,
            },
        ]
    );
    assert!(parsed
        .issues
        .iter()
        .any(|issue| issue.problem == ImportProblem::ElectermUnsupportedTunnel));
}
