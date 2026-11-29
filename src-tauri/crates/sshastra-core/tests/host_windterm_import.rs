use std::path::Path;

use sshastra_core::host_import::{parse_windterm, ImportProblem};
use sshastra_core::hosts::HostStore;

const SESSIONS: &[u8] = include_bytes!("fixtures/windterm-user.sessions");

#[test]
fn maps_ssh_sessions_addresses_users_ports_and_groups() {
    let parsed = parse_windterm(SESSIONS, "local");
    assert_eq!(parsed.hosts.len(), 3, "{:?}", parsed.issues);

    let direct = &parsed.hosts[0];
    assert_eq!(direct.name, "Direct");
    assert_eq!(direct.address, "direct.example.test");
    assert_eq!(direct.port, 22);
    assert_eq!(direct.user, "ops");
    assert_eq!(direct.keepalive_seconds, Some(30));
    assert!(direct.group_path.is_empty());

    let build = &parsed.hosts[1];
    assert_eq!(build.name, "Build server");
    assert_eq!(build.address, "build.example.test");
    assert_eq!(build.port, 2202);
    assert_eq!(build.user, "builder");
    assert_eq!(build.group_path, ["Work", "Production"]);
    assert_eq!(
        build.identity_file.as_deref(),
        Some(Path::new("~/.ssh/build.key"))
    );
    assert!(build.forward_agent);
    assert_eq!(build.keepalive_seconds, None);

    let gateway = &parsed.hosts[2];
    assert_eq!(gateway.name, "Gateway");
    assert_eq!(gateway.address, "2001:db8::16");
    assert_eq!(gateway.port, 22);
    assert_eq!(gateway.user, "local");
    assert_eq!(gateway.group_path, ["Work"]);
    assert!(gateway.identity_file.is_none());
    assert!(parsed.hosts.iter().all(|host| host.jump_host.is_none()
        && host.proxy_command.is_none()
        && host.forwards.is_empty()));
}

#[test]
fn reports_what_it_could_not_map_on_the_host_or_as_left_out() {
    let parsed = parse_windterm(SESSIONS, "local");
    let issue_hosts = parsed.issue_hosts();
    let issues: Vec<_> = parsed
        .issues
        .iter()
        .zip(&issue_hosts)
        .map(|(issue, host)| (issue.entry.as_str(), issue.dropped, *host, &issue.problem))
        .collect();
    assert_eq!(
        issues,
        [
            (
                "Build server",
                false,
                Some(1),
                &ImportProblem::WindtermCredentials
            ),
            (
                "Gateway",
                false,
                Some(2),
                &ImportProblem::WindtermCredentials
            ),
            (
                "Gateway",
                false,
                Some(2),
                &ImportProblem::WindtermDefaultUser
            ),
            ("Gateway", false, Some(2), &ImportProblem::WindtermKeyPath),
            (
                "Gateway",
                false,
                Some(2),
                &ImportProblem::WindtermUnsupportedSettings {
                    settings: "session.proxy, ssh.tunnels".into()
                }
            ),
            (
                "Local shell",
                true,
                None,
                &ImportProblem::WindtermUnsupportedSession
            ),
            (
                "Wrong port",
                true,
                None,
                &ImportProblem::WindtermInvalidPort
            ),
            (
                "Empty group",
                true,
                None,
                &ImportProblem::WindtermInvalidGroup
            ),
            ("No address", true, None, &ImportProblem::WindtermSession),
        ]
    );
}

#[test]
fn never_carries_the_saved_passwords() {
    let parsed = parse_windterm(SESSIONS, "local");
    assert!(!format!("{parsed:?}").contains("WINDTERM_TEST_SECRET_"));
    assert!(!format!("{parsed:?}").contains("WINDTERMTESTKEY"));

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("hosts.json");
    let mut store = HostStore::open(&path).unwrap();
    let report = store.import_config(parsed).unwrap();
    assert_eq!(report.imported, ["Direct", "Build server", "Gateway"]);
    assert!(!serde_json::to_string(&report)
        .unwrap()
        .contains("WINDTERM_TEST_SECRET_"));
    assert!(!std::fs::read_to_string(&path)
        .unwrap()
        .contains("WINDTERM_TEST_SECRET_"));
}

#[test]
fn imported_groups_nest_as_written() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = HostStore::open(dir.path().join("hosts.json")).unwrap();
    store
        .import_config(parse_windterm(SESSIONS, "local"))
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
fn reads_a_file_with_a_byte_order_mark_and_names_unlabelled_sessions_by_target() {
    let text = "\u{feff}[{\"session.protocol\":\"ssh\",\"session.target\":\"ops@db.example.test\",\"session.port\":\"2222\"}]";
    let parsed = parse_windterm(text.as_bytes(), "local");
    assert!(parsed.issues.is_empty(), "{:?}", parsed.issues);
    assert_eq!(parsed.hosts[0].name, "ops@db.example.test");
    assert_eq!(parsed.hosts[0].port, 2222);
}

#[test]
fn a_file_that_is_not_a_session_list_is_one_issue() {
    for bytes in [&b"not json"[..], b"{\"session.target\":\"a\"}", b"[1, 2"] {
        let parsed = parse_windterm(bytes, "local");
        assert!(parsed.hosts.is_empty());
        assert_eq!(parsed.issues.len(), 1, "{:?}", parsed.issues);
        assert!(parsed.issues[0].dropped);
        assert_eq!(parsed.issues[0].problem, ImportProblem::WindtermFile);
    }
    let parsed = parse_windterm(b"[\"session\", {\"session.protocol\":\"SSH\"}]", "local");
    assert!(parsed.hosts.is_empty());
    let problems: Vec<_> = parsed.issues.iter().map(|issue| &issue.problem).collect();
    assert_eq!(
        problems,
        [
            &ImportProblem::WindtermSession,
            &ImportProblem::WindtermSession
        ]
    );
}

#[test]
fn reads_gbk_names() {
    let parsed = parse_windterm(
        b"[{\"session.label\":\"\xb2\xe2\xca\xd4\",\"session.group\":\"\xb9\xa4\xd7\xf7\",\"session.protocol\":\"SSH\",\"session.target\":\"ops@db.example.test\"}]",
        "local",
    );
    assert_eq!(parsed.hosts[0].name, "测试");
    assert_eq!(parsed.hosts[0].group_path, ["工作"]);
}
