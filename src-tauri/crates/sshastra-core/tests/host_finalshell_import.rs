use std::path::Path;

use sshastra_core::host_import::{parse_finalshell, ImportProblem, ParsedConfig};
use sshastra_core::hosts::HostStore;

const DIRECT: &[u8] = include_bytes!("fixtures/finalshell-direct.json");
const BUILD: &[u8] = include_bytes!("fixtures/finalshell-build.json");
const GATEWAY: &[u8] = include_bytes!("fixtures/finalshell-gateway.json");
const DESKTOP: &[u8] = include_bytes!("fixtures/finalshell-desktop.json");

/// A FinalShell `conn` folder: Work and Production describe themselves in a
/// `folder.json`, Lab does not.
const CONN: &[(&str, &[u8])] = &[
    ("fs000000000direct_connect_config.json", DIRECT),
    (
        "Work/folder.json",
        br#"{"id":"fs00000folderwork","name":"Work","parent_id":"root"}"#,
    ),
    (
        "Work/Production/folder.json",
        br#"{"id":"fs00000folderprod","name":"Production","parent_id":"fs00000folderwork"}"#,
    ),
    (
        "Work/Production/fs0000000000build_connect_config.json",
        BUILD,
    ),
    ("Lab/fs00000000gateway_connect_config.json", GATEWAY),
    ("fs00000000desktop_connect_config.json", DESKTOP),
];

fn parse(files: &[(&str, &[u8])]) -> ParsedConfig {
    parse_finalshell(
        files.iter().map(|(path, bytes)| (Path::new(*path), *bytes)),
        "local",
    )
}

#[test]
fn maps_ssh_connections_addresses_users_ports_and_folders() {
    let parsed = parse(CONN);
    assert_eq!(parsed.hosts.len(), 3, "{:?}", parsed.issues);

    let direct = &parsed.hosts[0];
    assert_eq!(direct.name, "Direct");
    assert_eq!(direct.address, "direct.example.test");
    assert_eq!(direct.port, 22);
    assert_eq!(direct.user, "ops");
    assert!(direct.group_path.is_empty());

    let build = &parsed.hosts[1];
    assert_eq!(build.name, "Build server");
    assert_eq!(build.address, "build.example.test");
    assert_eq!(build.port, 2202);
    assert_eq!(build.user, "builder");
    assert_eq!(build.group_path, ["Work", "Production"]);

    let gateway = &parsed.hosts[2];
    assert_eq!(gateway.name, "Gateway");
    assert_eq!(gateway.address, "2001:db8::16");
    assert_eq!(gateway.user, "local");
    assert_eq!(gateway.group_path, ["Lab"]);
    assert!(parsed.hosts.iter().all(|host| host.identity_file.is_none()
        && host.jump_host.is_none()
        && host.proxy_command.is_none()
        && host.forwards.is_empty()));
}

#[test]
fn reports_what_it_could_not_map_on_the_host_or_as_left_out() {
    let parsed = parse(CONN);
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
                &ImportProblem::FinalshellCredentials
            ),
            (
                "Build server",
                false,
                Some(1),
                &ImportProblem::FinalshellUnsupportedSettings {
                    settings: "description, proxy_id".into()
                }
            ),
            (
                "Gateway",
                false,
                Some(2),
                &ImportProblem::FinalshellDefaultUser
            ),
            ("Gateway", false, Some(2), &ImportProblem::FinalshellKeyPath),
            (
                "Office desktop",
                true,
                None,
                &ImportProblem::FinalshellUnsupportedSession
            ),
        ]
    );
}

#[test]
fn never_carries_the_saved_passwords() {
    let parsed = parse(CONN);
    assert!(!format!("{parsed:?}").contains("FINALSHELL_TEST_SECRET_"));

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("hosts.json");
    let mut store = HostStore::open(&path).unwrap();
    let report = store.import_config(parsed).unwrap();
    assert_eq!(report.imported, ["Direct", "Build server", "Gateway"]);
    assert!(!serde_json::to_string(&report)
        .unwrap()
        .contains("FINALSHELL_TEST_SECRET_"));
    assert!(!std::fs::read_to_string(&path)
        .unwrap()
        .contains("FINALSHELL_TEST_SECRET_"));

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
    assert_eq!(
        names,
        [("Work", None), ("Production", Some("Work")), ("Lab", None)]
    );
}

#[test]
fn folders_named_by_their_folder_file_win_over_the_folder_names_on_disk() {
    // Folders on disk named by id, a list of folders in one file at the top.
    let folders = br#"[
        {"id":"a1","name":"Production","parent_id":"b2"},
        {"id":"b2","name":"Work","parent_id":"root"}
    ]"#;
    let connection = br#"{"name":"Web","host":"web.example.test","port":"2222","user_name":"ops","conection_type":100,"parent_id":"a1"}"#;
    let parsed = parse(&[
        ("folder.json", folders),
        ("b2/a1/x_connect_config.json", connection),
    ]);
    assert!(parsed.issues.is_empty(), "{:?}", parsed.issues);
    assert_eq!(parsed.hosts[0].group_path, ["Work", "Production"]);
    assert_eq!(parsed.hosts[0].port, 2222);
}

#[test]
fn drops_connections_it_cannot_read_without_reporting_their_values() {
    let connection = |fields: &str| {
        format!(
            r#"{{"name":"Web","host":"web.example.test","user_name":"ops","conection_type":100{fields}}}"#
        )
    };
    let invalid_port = connection(r#","port":"FINALSHELL_TEST_SECRET_port""#);
    let zero_port = connection(r#","port":0"#);
    let looping = connection(r#","parent_id":"l1""#);
    let no_address = r#"{"name":"Nowhere","host":"","conection_type":100}"#;
    let parsed = parse(&[
        ("a_connect_config.json", invalid_port.as_bytes()),
        ("b_connect_config.json", zero_port.as_bytes()),
        (
            "folder.json",
            br#"[{"id":"l1","name":"One","parent_id":"l2"},{"id":"l2","name":"Two","parent_id":"l1"}]"#,
        ),
        ("c_connect_config.json", looping.as_bytes()),
        ("d_connect_config.json", no_address.as_bytes()),
        ("e_connect_config.json", b"not json"),
    ]);
    assert!(parsed.hosts.is_empty());
    let issues: Vec<_> = parsed
        .issues
        .iter()
        .map(|issue| (issue.entry.as_str(), issue.dropped, &issue.problem))
        .collect();
    assert_eq!(
        issues,
        [
            ("Web", true, &ImportProblem::FinalshellInvalidPort),
            ("Web", true, &ImportProblem::FinalshellInvalidPort),
            ("Web", true, &ImportProblem::FinalshellInvalidGroup),
            ("Nowhere", true, &ImportProblem::FinalshellSession),
            (
                "e_connect_config.json",
                true,
                &ImportProblem::FinalshellFile
            ),
        ]
    );
    assert!(!format!("{parsed:?}").contains("FINALSHELL_TEST_SECRET_"));
}

#[test]
fn reads_gbk_names_and_folders() {
    let parsed = parse(&[(
        "\u{5de5}\u{4f5c}/x_connect_config.json",
        b"{\"name\":\"\xb2\xe2\xca\xd4\",\"host\":\"db.example.test\",\"user_name\":\"ops\",\"conection_type\":100}",
    )]);
    assert_eq!(parsed.hosts[0].name, "测试");
    assert_eq!(parsed.hosts[0].group_path, ["工作"]);
}
