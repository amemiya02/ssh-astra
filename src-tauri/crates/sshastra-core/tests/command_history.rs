use std::fs;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use serde_json::json;
use sshastra_core::hosts::{HostDraft, HostId, HostStore};
use sshastra_core::terminal::{CommandHistory, HistoryEntry, TerminalSettings};

const DAY_MS: u64 = 24 * 60 * 60 * 1000;

fn enabled() -> TerminalSettings {
    TerminalSettings {
        command_history: true,
        ..TerminalSettings::default()
    }
}

/// The command lines `history` lists for `host`, most recently used first.
fn commands(history: &CommandHistory, host: &HostId) -> Vec<String> {
    history
        .list(&enabled(), host)
        .unwrap()
        .into_iter()
        .map(|entry| entry.command)
        .collect()
}

/// A history whose clock reads the returned cell, in Unix milliseconds.
fn history_at(dir: std::path::PathBuf) -> (CommandHistory, Arc<AtomicU64>) {
    let now = Arc::new(AtomicU64::new(1_800_000_000_000));
    let clock = now.clone();
    let history = CommandHistory::with_clock(dir, move || clock.load(Ordering::SeqCst));
    (history, now)
}

fn draft(name: &str) -> HostDraft {
    serde_json::from_value(json!({
        "name": name,
        "address": "test.example",
        "port": 22,
        "user": "test",
        "auth": { "type": "password" },
    }))
    .unwrap()
}

#[test]
fn history_is_opt_in_and_local_to_each_saved_host() {
    let dir = tempfile::tempdir().unwrap();
    let mut hosts = HostStore::open(dir.path().join("hosts.json")).unwrap();
    let first = hosts.upsert(None, draft("first")).unwrap();
    let second = hosts.upsert(None, draft("second")).unwrap();
    let history_dir = dir.path().join("command-history");
    let history = CommandHistory::new(history_dir.clone());
    let enabled = TerminalSettings {
        command_history: true,
        ..TerminalSettings::default()
    };
    history.clear(&first.id).unwrap();
    for (settings, command) in [
        (TerminalSettings::default(), "echo disabled"),
        (
            TerminalSettings {
                shell_integration: false,
                ..enabled.clone()
            },
            "echo no integration",
        ),
        (enabled.clone(), " echo private"),
        (enabled.clone(), ""),
    ] {
        history
            .record(&settings, &hosts, &first.id, command)
            .unwrap();
    }
    let temporary = HostId::from("unsaved-host".to_owned());
    history
        .record(&enabled, &hosts, &temporary, "echo temporary")
        .unwrap();
    assert!(commands(&history, &temporary).is_empty());
    assert!(commands(&history, &first.id).is_empty());
    assert!(!history_dir.exists());

    let command = "echo 'synthetic command history entry'";
    let multiline = "printf '%s\n' '分\n行'";
    history
        .record(&enabled, &hosts, &first.id, command)
        .unwrap();
    history
        .record(&enabled, &hosts, &first.id, multiline)
        .unwrap();
    history
        .record(&enabled, &hosts, &first.id, command)
        .unwrap();
    history.record(&enabled, &hosts, &second.id, "pwd").unwrap();
    history
        .record(
            &TerminalSettings::default(),
            &hosts,
            &first.id,
            "echo paused",
        )
        .unwrap();
    let reopened = CommandHistory::new(history_dir.clone());
    assert_eq!(commands(&reopened, &first.id), [command, multiline]);
    assert_eq!(commands(&reopened, &second.id), ["pwd"]);
    assert!(fs::read_dir(&history_dir).unwrap().any(|entry| {
        let file = entry.unwrap();
        let text = fs::read_to_string(file.path()).unwrap();
        assert_eq!(file.path().extension().unwrap(), "json");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        }
        text.contains(command)
    }));

    let export = dir.path().join("hosts-export.json");
    hosts.export_to(&export).unwrap();
    let exported = fs::read_to_string(&export).unwrap();
    assert!(!exported.contains("synthetic command history entry"));
    assert!(!exported.contains("commandHistory"));
    assert!(!exported.contains("command-history"));

    reopened.clear(&first.id).unwrap();
    assert!(commands(&reopened, &first.id).is_empty());
    assert_eq!(commands(&reopened, &second.id), ["pwd"]);
    assert_eq!(fs::read_dir(history_dir).unwrap().count(), 1);
}

#[test]
fn adding_a_command_keeps_the_newest_five_thousand_unique_lines() {
    let dir = tempfile::tempdir().unwrap();
    let mut hosts = HostStore::open(dir.path().join("hosts.json")).unwrap();
    let host = hosts.upsert(None, draft("test")).unwrap();
    let history_dir = dir.path().join("command-history");
    let history = CommandHistory::new(history_dir.clone());
    let enabled = TerminalSettings {
        command_history: true,
        ..TerminalSettings::default()
    };
    history
        .record(&enabled, &hosts, &host.id, "echo initial")
        .unwrap();
    let path = fs::read_dir(history_dir)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    // Start from a full store without making five thousand durable writes.
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let full: Vec<_> = (0..5_000u64)
        .map(|index| json!({ "command": format!("echo {index}"), "count": 1, "lastUsed": now - index }))
        .collect();
    fs::write(
        path,
        serde_json::to_vec(&json!({ "version": 2, "commands": full })).unwrap(),
    )
    .unwrap();

    history
        .record(&enabled, &hosts, &host.id, "echo new")
        .unwrap();
    let after = commands(&history, &host.id);
    assert_eq!(after.len(), 5_000);
    assert_eq!(after.first().unwrap(), "echo new");
    assert_eq!(after.last().unwrap(), "echo 4998");

    history
        .record(&enabled, &hosts, &host.id, "echo 11")
        .unwrap();
    let after = commands(&history, &host.id);
    assert_eq!(after.len(), 5_000);
    assert_eq!(after.first().unwrap(), "echo 11");
    assert_eq!(after.iter().filter(|line| *line == "echo 11").count(), 1);
}

#[test]
fn a_command_keeps_how_often_and_when_it_last_ran() {
    let dir = tempfile::tempdir().unwrap();
    let mut hosts = HostStore::open(dir.path().join("hosts.json")).unwrap();
    let host = hosts.upsert(None, draft("test")).unwrap();
    let (history, now) = history_at(dir.path().join("command-history"));
    let start = now.load(Ordering::SeqCst);

    history.record(&enabled(), &hosts, &host.id, "ls").unwrap();
    now.fetch_add(1_000, Ordering::SeqCst);
    history.record(&enabled(), &hosts, &host.id, "ls").unwrap();
    now.fetch_add(1_000, Ordering::SeqCst);
    history.record(&enabled(), &hosts, &host.id, "pwd").unwrap();
    now.fetch_add(1_000, Ordering::SeqCst);
    history.record(&enabled(), &hosts, &host.id, "ls").unwrap();

    let entry = |command: &str, count, last_used| HistoryEntry {
        command: command.to_owned(),
        count,
        last_used,
    };
    assert_eq!(
        history.list(&enabled(), &host.id).unwrap(),
        [
            entry("ls", 3, start + 3_000),
            entry("pwd", 1, start + 2_000)
        ]
    );
}

#[test]
fn commands_unused_for_longer_than_the_retention_period_are_dropped() {
    let dir = tempfile::tempdir().unwrap();
    let mut hosts = HostStore::open(dir.path().join("hosts.json")).unwrap();
    let host = hosts.upsert(None, draft("test")).unwrap();
    let history_dir = dir.path().join("command-history");
    let (history, now) = history_at(history_dir.clone());
    // As the UI saves it in the `terminal` section.
    let keep_30_days: TerminalSettings =
        serde_json::from_value(json!({ "commandHistory": true, "commandHistoryDays": 30 }))
            .unwrap();

    history
        .record(&keep_30_days, &hosts, &host.id, "echo old")
        .unwrap();
    now.fetch_add(20 * DAY_MS, Ordering::SeqCst);
    history
        .record(&keep_30_days, &hosts, &host.id, "echo recent")
        .unwrap();
    now.fetch_add(11 * DAY_MS, Ordering::SeqCst);
    let listed: Vec<_> = history
        .list(&keep_30_days, &host.id)
        .unwrap()
        .into_iter()
        .map(|entry| entry.command)
        .collect();
    assert_eq!(listed, ["echo recent"]);
    // The file no longer holds it either.
    let file = fs::read_dir(&history_dir).unwrap().next().unwrap().unwrap();
    assert!(!fs::read_to_string(file.path())
        .unwrap()
        .contains("echo old"));

    // Once nothing is left, neither is the file.
    now.fetch_add(30 * DAY_MS, Ordering::SeqCst);
    assert!(history.list(&keep_30_days, &host.id).unwrap().is_empty());
    assert_eq!(fs::read_dir(&history_dir).unwrap().count(), 0);
}

#[test]
fn one_command_can_be_removed_from_a_hosts_history() {
    let dir = tempfile::tempdir().unwrap();
    let mut hosts = HostStore::open(dir.path().join("hosts.json")).unwrap();
    let host = hosts.upsert(None, draft("test")).unwrap();
    let history_dir = dir.path().join("command-history");
    let history = CommandHistory::new(history_dir.clone());
    for command in ["echo one", "echo two"] {
        history
            .record(&enabled(), &hosts, &host.id, command)
            .unwrap();
    }

    assert!(!history.remove(&host.id, "echo three").unwrap());
    assert!(history.remove(&host.id, "echo one").unwrap());
    assert_eq!(commands(&history, &host.id), ["echo two"]);
    assert!(history.remove(&host.id, "echo two").unwrap());
    assert!(commands(&history, &host.id).is_empty());
    assert_eq!(fs::read_dir(&history_dir).unwrap().count(), 0);
}

#[test]
fn a_history_file_from_a_newer_version_is_never_overwritten() {
    let dir = tempfile::tempdir().unwrap();
    let mut hosts = HostStore::open(dir.path().join("hosts.json")).unwrap();
    let host = hosts.upsert(None, draft("test")).unwrap();
    let history_dir = dir.path().join("command-history");
    let history = CommandHistory::new(history_dir.clone());
    history.record(&enabled(), &hosts, &host.id, "pwd").unwrap();
    let file = fs::read_dir(&history_dir)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let newer = r#"{ "version": 99, "commands": [] }"#;
    fs::write(&file, newer).unwrap();

    assert!(history.record(&enabled(), &hosts, &host.id, "ls").is_err());
    assert!(history.list(&enabled(), &host.id).is_err());
    assert!(history.remove(&host.id, "pwd").is_err());
    assert_eq!(fs::read_to_string(&file).unwrap(), newer);
}

#[test]
fn record_saved_updates_most_recent_command_in_place() {
    let dir = tempfile::tempdir().unwrap();
    let mut hosts = HostStore::open(dir.path().join("hosts.json")).unwrap();
    let host = hosts.upsert(None, draft("test")).unwrap();
    let (history, now) = history_at(dir.path().join("command-history"));
    let t0 = now.load(Ordering::SeqCst);

    assert!(history
        .record_saved(&enabled(), &host.id, "git status")
        .unwrap());
    now.fetch_add(5_000, Ordering::SeqCst);
    assert!(history
        .record_saved(&enabled(), &host.id, "git status")
        .unwrap());
    assert_eq!(
        history.list(&enabled(), &host.id).unwrap(),
        [HistoryEntry {
            command: "git status".to_owned(),
            count: 2,
            last_used: t0 + 5_000,
        }]
    );
}
