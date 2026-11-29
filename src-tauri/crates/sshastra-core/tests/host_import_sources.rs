//! Reading import sources from disk: files, and folders read through
//! bounded snapshots that never follow links.

use std::fs;
use std::path::Path;

use sshastra_core::host_import::{recognize_path, ImportFormat, ImportProblem, RecognizedSource};

#[test]
#[cfg(unix)]
fn xshell_source_reads_only_regular_sessions_under_the_selected_folder() {
    use std::os::unix::fs::symlink;

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("Sessions");
    let external = temp.path().join("Unselected");
    fs::create_dir_all(root.join("Work/Production")).unwrap();
    fs::create_dir(&external).unwrap();
    let session = "[CONNECTION]\nProtocol=SSH\nHost=host.example.test\n";
    fs::write(root.join("Work/Production/Build.XSH"), session).unwrap();
    fs::write(root.join("Not a session.txt"), session).unwrap();
    fs::write(external.join("Outside.xsh"), session).unwrap();
    symlink(external.join("Outside.xsh"), root.join("Linked.xsh")).unwrap();
    symlink(&external, root.join("Linked folder")).unwrap();

    let parsed = ImportFormat::Xshell.read(&root, "tester").unwrap();
    assert_eq!(parsed.hosts.len(), 1);
    assert_eq!(parsed.hosts[0].name, "Build");
    assert_eq!(parsed.hosts[0].group_path, ["Work", "Production"]);
    assert!(parsed
        .issues
        .iter()
        .any(|issue| issue.entry == "Linked.xsh" && issue.dropped));
    assert!(!format!("{parsed:?}").contains("Unselected"));
}

#[test]
fn securecrt_source_reads_ini_sessions_and_ignores_reserved_files() {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir(root.path().join("Work")).unwrap();
    let session = "S:\"Protocol Name\"=SSH2\nS:\"Hostname\"=host.example.test\n";
    fs::write(root.path().join("Work/Build.INI"), session).unwrap();
    fs::write(root.path().join("Other.xsh"), session).unwrap();
    fs::write(root.path().join("Work/__FolderData__.ini"), session).unwrap();
    for file in ["DEFAULT.ini", "Oversized.ini"] {
        fs::File::create(root.path().join(file))
            .unwrap()
            .set_len(1024 * 1024)
            .unwrap();
    }

    let parsed = ImportFormat::Securecrt
        .read(&root.path(), "tester")
        .unwrap();
    assert_eq!(parsed.hosts.len(), 1);
    assert_eq!(parsed.hosts[0].name, "Build");
    assert_eq!(parsed.hosts[0].group_path, ["Work"]);
    let skipped: Vec<_> = parsed.issues.iter().filter(|issue| issue.dropped).collect();
    assert_eq!(skipped.len(), 1);
    assert_eq!(skipped[0].entry, "Oversized.ini");
    assert_eq!(skipped[0].problem, ImportProblem::SecurecrtFolderLimit);
    assert_eq!(
        serde_json::to_value(&skipped[0].problem).unwrap(),
        serde_json::json!({ "kind": "securecrtFolderLimit" }),
    );
}

#[test]
fn xshell_source_reports_oversized_files_without_losing_other_sessions() {
    let root = tempfile::tempdir().unwrap();
    fs::write(
        root.path().join("Build.xsh"),
        "[CONNECTION]\nProtocol=SSH\nHost=host.example.test\n",
    )
    .unwrap();
    let oversized = fs::File::create(root.path().join("Oversized.xsh")).unwrap();
    oversized.set_len(1024 * 1024).unwrap();

    let parsed = ImportFormat::Xshell
        .read(&root.path().to_owned(), "tester")
        .unwrap();
    assert_eq!(parsed.hosts[0].name, "Build");
    assert_eq!(parsed.hosts.len(), 1);
    assert!(parsed
        .issues
        .iter()
        .any(|issue| issue.entry == "Oversized.xsh"
            && issue.problem == ImportProblem::XshellFolderLimit
            && issue.dropped));
}

#[test]
fn recognizes_a_chosen_file_or_folder_by_its_content() {
    let temp = tempfile::tempdir().unwrap();
    let sessions = temp.path().join("Sessions");
    fs::create_dir_all(sessions.join("Work")).unwrap();
    fs::write(
        sessions.join("Work/Build.ini"),
        "S:\"Protocol Name\"=SSH2\nS:\"Hostname\"=host.example.test\n",
    )
    .unwrap();
    fs::write(sessions.join("readme.txt"), "notes").unwrap();
    let recognized = |path: &Path| recognize_path(path).unwrap();
    assert_eq!(
        recognized(&sessions),
        RecognizedSource {
            folder: true,
            format: Some(ImportFormat::Securecrt),
        }
    );
    assert_eq!(
        recognized(&sessions.join("readme.txt")),
        RecognizedSource {
            folder: false,
            format: None,
        }
    );
    let list = temp.path().join("hosts.txt");
    fs::write(&list, "Name,Address,Username\nweb,web.example.test,ops\n").unwrap();
    assert_eq!(
        recognized(&list),
        RecognizedSource {
            folder: false,
            format: Some(ImportFormat::Csv),
        }
    );
    assert!(recognize_path(&temp.path().join("missing")).is_err());
}

#[test]
fn csv_source_reads_gbk_text() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("hosts.csv");
    // "Name,Address,Username" then a Host named 测试 in GBK.
    fs::write(
        &path,
        b"Name,Address,Username\r\n\xb2\xe2\xca\xd4,web.example.test,ops\r\n",
    )
    .unwrap();
    let parsed = ImportFormat::Csv.read(&path, "tester").unwrap();
    assert_eq!(parsed.hosts[0].name, "测试");
}

#[test]
fn finalshell_source_reads_connections_and_folder_files_under_the_selected_folder() {
    let temp = tempfile::tempdir().unwrap();
    let conn = temp.path().join("conn");
    fs::create_dir_all(conn.join("f1")).unwrap();
    fs::write(
        conn.join("f1/folder.json"),
        r#"{"id":"f1","name":"Work","parent_id":"root"}"#,
    )
    .unwrap();
    let connection = r#"{"name":"Web","host":"web.example.test","user_name":"ops","conection_type":100,"parent_id":"f1","password":"FINALSHELL_TEST_SECRET"}"#;
    fs::write(conn.join("f1/a1_connect_config.json"), connection).unwrap();
    fs::write(conn.join("config.json"), connection).unwrap();
    assert_eq!(
        recognize_path(&conn).unwrap(),
        RecognizedSource {
            folder: true,
            format: Some(ImportFormat::Finalshell),
        }
    );
    let parsed = ImportFormat::Finalshell.read(&conn, "tester").unwrap();
    assert_eq!(parsed.hosts.len(), 1, "{:?}", parsed.issues);
    assert_eq!(parsed.hosts[0].name, "Web");
    assert_eq!(parsed.hosts[0].group_path, ["Work"]);
    assert!(!format!("{parsed:?}").contains("FINALSHELL_TEST_SECRET"));
}

#[test]
fn windterm_source_reads_its_session_file() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("user.sessions");
    fs::write(
        &path,
        r#"[{"session.label":"Web","session.group":"Work>Web","session.protocol":"SSH","session.target":"ops@web.example.test","session.autoLogin":"WINDTERM_TEST_SECRET"}]"#,
    )
    .unwrap();
    assert_eq!(
        recognize_path(&path).unwrap(),
        RecognizedSource {
            folder: false,
            format: Some(ImportFormat::Windterm),
        }
    );
    let parsed = ImportFormat::Windterm.read(&path, "tester").unwrap();
    assert_eq!(parsed.hosts[0].name, "Web");
    assert_eq!(parsed.hosts[0].group_path, ["Work", "Web"]);
    assert!(!format!("{parsed:?}").contains("WINDTERM_TEST_SECRET"));
}

#[test]
fn electerm_source_reads_its_bookmarks_export() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("bookmarks-2026-11-29-10-00-00.json");
    fs::write(
        &path,
        r#"{"bookmarkGroups":[{"id":"g1","title":"Work","bookmarkIds":["b1"],"bookmarkGroupIds":[]}],"bookmarks":[{"id":"b1","type":"ssh","title":"Web","host":"web.example.test","username":"ops","password":"ELECTERM_TEST_SECRET"}]}"#,
    )
    .unwrap();
    assert_eq!(
        recognize_path(&path).unwrap(),
        RecognizedSource {
            folder: false,
            format: Some(ImportFormat::Electerm),
        }
    );
    let parsed = ImportFormat::Electerm.read(&path, "tester").unwrap();
    assert_eq!(parsed.hosts[0].name, "Web");
    assert_eq!(parsed.hosts[0].group_path, ["Work"]);
    assert!(!format!("{parsed:?}").contains("ELECTERM_TEST_SECRET"));
}
