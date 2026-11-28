use std::fs;

use sshastra_core::hosts::HostId;
use sshastra_core::snippets::{
    AskAnswer, SnippetDraft, SnippetKey, SnippetStep, SnippetStore, SnippetStoreError,
};

fn draft() -> SnippetDraft {
    SnippetDraft {
        name: " Check disk ".into(),
        command: "  printf '%s\\n' '${dir:/}'\ndf -h  \n".into(),
        group: Some(" Ops ".into()),
        host_ids: vec!["host-1".to_owned().into(), "host-2".to_owned().into()],
        send_enter: false,
        steps: Vec::new(),
    }
}

fn steps() -> Vec<SnippetStep> {
    vec![
        SnippetStep::Text {
            text: "sudo -k; sudo -v".into(),
            enter: true,
        },
        SnippetStep::WaitOutput {
            text: "password".into(),
            timeout_seconds: 10,
        },
        SnippetStep::Ask {
            question: " Your sudo password ".into(),
            answer: AskAnswer::Secret,
        },
        SnippetStep::Key {
            key: SnippetKey::CtrlC,
        },
        SnippetStep::WaitCommand {
            timeout_seconds: 60,
        },
    ]
}

#[test]
fn snippet_changes_survive_reopen_and_keep_every_command_character() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("snippets.json");
    let mut store = SnippetStore::open(&path).unwrap();
    assert!(store.list().is_empty());
    assert!(!path.exists());

    let original = store.upsert(None, draft()).unwrap();
    assert_eq!(original.draft.name, "Check disk");
    assert_eq!(original.draft.group.as_deref(), Some("Ops"));
    assert_eq!(original.draft.command, draft().command);
    assert_eq!(original.draft.host_ids, draft().host_ids);
    assert!(!original.draft.send_enter);
    assert_eq!(
        SnippetStore::open(&path).unwrap().list(),
        std::slice::from_ref(&original)
    );

    let mut update = draft();
    update.group = Some(" ".into());
    update.host_ids = vec![HostId::from("host-2".to_owned()); 2];
    update.send_enter = true;
    let edited = store.upsert(Some(original.id.clone()), update).unwrap();
    assert_eq!(edited.id, original.id);
    assert_eq!(edited.draft.group, None);
    assert_eq!(edited.draft.host_ids, [HostId::from("host-2".to_owned())]);
    assert!(edited.draft.send_enter);
    assert_eq!(SnippetStore::open(&path).unwrap().list(), &[edited]);

    store.delete(&original.id).unwrap();
    assert!(SnippetStore::open(&path).unwrap().list().is_empty());
}

#[test]
fn current_version_can_load_minimal_data_and_uses_default_enter() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("snippets.json");
    fs::write(
        &path,
        r#"{"version":1,"snippets":[{"id":"fixed","name":"Where am I?","command":"pwd"}]}"#,
    )
    .unwrap();
    let mut store = SnippetStore::open(&path).unwrap();
    let sample = &store.list()[0];
    assert!(sample.draft.send_enter);
    assert!(sample.draft.host_ids.is_empty());
    assert_eq!(sample.draft.group, None);
    store.upsert(None, draft()).unwrap();
    let json: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(json["version"], 2);
    assert_eq!(json["snippets"][0]["id"], "fixed");
    assert_eq!(json["snippets"][0]["command"], "pwd");
}

#[test]
fn corrupt_and_newer_files_are_reported_without_being_replaced() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("snippets.json");
    for text in [
        "{ invalid",
        r#"{"version":1,"snippets":[] , "bad":}"#,
        r#"{"version":1,"snippets":[{"id":"fixed","name":"Missing command"}]}"#,
    ] {
        fs::write(&path, text).unwrap();
        assert!(matches!(
            SnippetStore::open(&path),
            Err(SnippetStoreError::Corrupt(_))
        ));
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
    }
    let newer = r#"{"version":99,"futureField":true}"#;
    fs::write(&path, newer).unwrap();
    assert!(matches!(
        SnippetStore::open(&path),
        Err(SnippetStoreError::UnsupportedVersion(99))
    ));
    assert_eq!(fs::read_to_string(&path).unwrap(), newer);
}

#[test]
fn a_failed_atomic_replacement_leaves_the_previous_snapshot_and_cleans_its_stage() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("snippets.json");
    let backup = dir.path().join("previous.json");
    let mut store = SnippetStore::open(&path).unwrap();
    let original = store.upsert(None, draft()).unwrap();
    fs::rename(&path, &backup).unwrap();
    fs::create_dir(&path).unwrap();

    assert!(matches!(
        store.delete(&original.id),
        Err(SnippetStoreError::Io { .. })
    ));
    assert_eq!(store.list(), std::slice::from_ref(&original));
    assert_eq!(
        SnippetStore::open(&backup).unwrap().list(),
        std::slice::from_ref(&original)
    );
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    fs::remove_dir(&path).unwrap();
    fs::rename(&backup, &path).unwrap();
    store.delete(&original.id).unwrap();
    assert!(SnippetStore::open(&path).unwrap().list().is_empty());
}

#[test]
fn export_and_import_round_trip_snippet_drafts_and_assign_new_ids() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("snippets.json");
    let export = dir.path().join("sshastra-snippets.json");
    let destination = dir.path().join("destination.json");
    let mut store = SnippetStore::open(&path).unwrap();
    let original = store.upsert(None, draft()).unwrap();
    let original_bytes = fs::read(&path).unwrap();
    store.export_to(&export).unwrap();

    let mut imported = SnippetStore::open(&destination).unwrap();
    let report = imported.import_from(&export).unwrap();
    assert!(report.skipped.is_empty());
    assert_eq!(report.added.len(), 1);
    assert_eq!(report.added[0].draft, original.draft);
    assert_ne!(report.added[0].id, original.id);
    assert_eq!(
        SnippetStore::open(&destination).unwrap().list(),
        report.added
    );
    assert_eq!(fs::read(&path).unwrap(), original_bytes);
}

#[test]
fn import_skips_every_duplicate_name_against_saved_and_earlier_imported_snippets() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("snippets.json");
    let incoming = dir.path().join("incoming.json");
    let mut store = SnippetStore::open(&path).unwrap();
    let original = store.upsert(None, draft()).unwrap();
    fs::write(
        &incoming,
        r#"{"format":"sshastra-snippets","version":1,"snippets":[
            {"id":"a","name":" Check disk ","command":"different"},
            {"id":"b","name":" uptime  ","command":"first"},
            {"id":"c","name":"uptime","command":"second"},
            {"id":"d","name":"check disk","command":"different case"},
            {"id":"e","name":"Check disk","command":"different again"}
        ]}"#,
    )
    .unwrap();

    let report = store.import_from(&incoming).unwrap();
    assert_eq!(report.skipped, ["Check disk", "uptime", "Check disk"]);
    assert_eq!(report.added.len(), 2);
    assert_eq!(report.added[0].draft.name, "uptime");
    assert_eq!(report.added[0].draft.command, "first");
    assert_eq!(report.added[1].draft.name, "check disk");
    assert_eq!(store.list()[0], original);
    assert_eq!(SnippetStore::open(&path).unwrap().list(), store.list());

    let saved = fs::read(&path).unwrap();
    let repeated = store.import_from(&incoming).unwrap();
    assert!(repeated.added.is_empty());
    assert_eq!(
        repeated.skipped,
        ["Check disk", "uptime", "uptime", "check disk", "Check disk"]
    );
    assert_eq!(fs::read(&path).unwrap(), saved);
}

#[test]
fn rejected_imports_leave_the_preexisting_library_intact() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("snippets.json");
    let incoming = dir.path().join("incoming.json");
    let backup = dir.path().join("previous.json");
    let mut store = SnippetStore::open(&path).unwrap();
    let original = store.upsert(None, draft()).unwrap();
    let saved = fs::read(&path).unwrap();

    for malformed in [
        r#"{"format":"sshastra-hosts","version":1,"snippets":[]}"#,
        r#"{"version":1,"snippets":[{"id":"valid","name":"New","command":"pwd"},
            {"id":"bad","name":"Check disk","command":" "}]}"#,
        r#"{"version":1,"snippets":[{"id":"bad","name":"New","command":"pwd","hostIds":"all"}]}"#,
    ] {
        fs::write(&incoming, malformed).unwrap();
        assert!(matches!(
            store.import_from(&incoming),
            Err(SnippetStoreError::Corrupt(_))
        ));
        assert_eq!(store.list(), std::slice::from_ref(&original));
        assert_eq!(fs::read(&path).unwrap(), saved);
    }
    fs::write(&incoming, r#"{"version":99,"snippets":[]}"#).unwrap();
    assert!(matches!(
        store.import_from(&incoming),
        Err(SnippetStoreError::UnsupportedVersion(99))
    ));
    assert_eq!(store.list(), std::slice::from_ref(&original));
    assert_eq!(fs::read(&path).unwrap(), saved);

    fs::write(
        &incoming,
        r#"{"version":1,"snippets":[{"id":"a","name":"New","command":"pwd"}]}"#,
    )
    .unwrap();
    fs::rename(&path, &backup).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(matches!(
        store.import_from(&incoming),
        Err(SnippetStoreError::Io { .. })
    ));
    assert_eq!(store.list(), std::slice::from_ref(&original));
    assert_eq!(fs::read(&backup).unwrap(), saved);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
}

#[test]
fn steps_are_saved_in_order_and_a_lone_text_step_is_a_plain_command() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("snippets.json");
    let mut store = SnippetStore::open(&path).unwrap();

    let mut multi = draft();
    multi.command = String::new();
    multi.steps = steps();
    let saved = store.upsert(None, multi).unwrap();
    assert_eq!(saved.draft.command, "");
    assert_eq!(saved.draft.steps.len(), 5);
    assert!(
        matches!(&saved.draft.steps[2], SnippetStep::Ask { question, .. } if question == "Your sudo password")
    );
    assert_eq!(
        SnippetStore::open(&path).unwrap().list(),
        std::slice::from_ref(&saved)
    );

    let json: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(json["version"], 2);
    assert_eq!(
        json["snippets"][0]["steps"],
        serde_json::json!([
            { "type": "text", "text": "sudo -k; sudo -v", "enter": true },
            { "type": "waitOutput", "text": "password", "timeoutSeconds": 10 },
            { "type": "ask", "question": "Your sudo password", "answer": "secret" },
            { "type": "key", "key": "ctrlC" },
            { "type": "waitCommand", "timeoutSeconds": 60 },
        ])
    );

    let mut single = draft();
    single.command = "ignored".into();
    single.steps = vec![SnippetStep::Text {
        text: "uptime".into(),
        enter: false,
    }];
    let plain = store.upsert(Some(saved.id.clone()), single).unwrap();
    assert_eq!(plain.draft.command, "uptime");
    assert!(!plain.draft.send_enter);
    assert!(plain.draft.steps.is_empty());
}

#[test]
fn incomplete_steps_are_refused() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = SnippetStore::open(dir.path().join("snippets.json")).unwrap();
    let incomplete = [
        SnippetStep::Text {
            text: " ".into(),
            enter: false,
        },
        SnippetStep::WaitOutput {
            text: "".into(),
            timeout_seconds: 5,
        },
        SnippetStep::WaitOutput {
            text: "$".into(),
            timeout_seconds: 0,
        },
        SnippetStep::WaitCommand {
            timeout_seconds: 3601,
        },
        SnippetStep::Ask {
            question: " ".into(),
            answer: AskAnswer::None,
        },
    ];
    for step in incomplete {
        let mut multi = draft();
        multi.steps = vec![
            SnippetStep::Key {
                key: SnippetKey::Enter,
            },
            step,
        ];
        assert!(matches!(
            store.upsert(None, multi),
            Err(SnippetStoreError::InvalidStep(2))
        ));
    }
    // Enter alone is a complete text step.
    let mut enter = draft();
    enter.steps = vec![
        SnippetStep::Text {
            text: "".into(),
            enter: true,
        },
        SnippetStep::Key {
            key: SnippetKey::Tab,
        },
    ];
    store.upsert(None, enter).unwrap();
    assert!(store.list()[0].draft.command.is_empty());
}

#[test]
fn version_1_libraries_and_exports_load_as_plain_commands() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("snippets.json");
    let old = r#"{"version":1,"snippets":[{"id":"fixed","name":"Disk","command":"df -h","group":null,"hostIds":[],"sendEnter":false}]}"#;
    fs::write(&path, old).unwrap();
    let store = SnippetStore::open(&path).unwrap();
    assert_eq!(store.list()[0].draft.command, "df -h");
    assert!(store.list()[0].draft.steps.is_empty());
    assert_eq!(fs::read_to_string(&path).unwrap(), old);

    let incoming = dir.path().join("old-export.json");
    fs::write(
        &incoming,
        old.replace(
            r#"{"version""#,
            r#"{"format":"sshastra-snippets","version""#,
        ),
    )
    .unwrap();
    let mut destination = SnippetStore::open(dir.path().join("destination.json")).unwrap();
    let report = destination.import_from(&incoming).unwrap();
    assert_eq!(report.added[0].draft, store.list()[0].draft);
}

#[test]
fn exports_carry_steps() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = SnippetStore::open(dir.path().join("snippets.json")).unwrap();
    let mut multi = draft();
    multi.steps = steps();
    let saved = store.upsert(None, multi).unwrap();
    let export = dir.path().join("export.json");
    store.export_to(&export).unwrap();
    let mut destination = SnippetStore::open(dir.path().join("destination.json")).unwrap();
    let report = destination.import_from(&export).unwrap();
    assert_eq!(report.added[0].draft, saved.draft);
}
