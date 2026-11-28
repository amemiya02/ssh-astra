//! Saved screens (`terminal::ScreenSnapshots`): one file per pane, private
//! to the user, within a total size, deleted with its pane.

use serde_json::json;
use sshastra_core::ssh::durable::{DurableId, DurableResume};
use sshastra_core::terminal::{ScreenSnapshot, ScreenSnapshots, TerminalSize};

fn snapshot(screen: &str) -> ScreenSnapshot {
    ScreenSnapshot {
        size: TerminalSize { cols: 80, rows: 24 },
        offset: 1234,
        screen: screen.to_owned(),
        durable: None,
        view: json!({ "scrollOffset": 0, "marks": [] }),
    }
}

fn store() -> (tempfile::TempDir, ScreenSnapshots) {
    let dir = tempfile::tempdir().unwrap();
    let store = ScreenSnapshots::new(dir.path().join("screens"));
    (dir, store)
}

fn files(store_dir: &std::path::Path) -> usize {
    std::fs::read_dir(store_dir).map_or(0, |entries| entries.count())
}

#[test]
fn a_saved_screen_loads_back_by_pane() {
    let (_dir, store) = store();
    assert_eq!(store.load("pane-a"), None);

    let mut saved = snapshot("$ echo hi\r\nhi\r\n$ ");
    saved.durable = Some(DurableResume {
        id: DurableId::try_from("0123456789abcdef".to_owned()).unwrap(),
        from: 77,
        integrated: true,
    });
    store.save("pane-a", &saved).unwrap();
    store.save("pane-b", &snapshot("other")).unwrap();

    assert_eq!(store.load("pane-a"), Some(saved));
    assert_eq!(store.load("pane-b").unwrap().screen, "other");
}

#[test]
fn saving_again_replaces_the_pane_screen() {
    let (dir, store) = store();
    store.save("pane", &snapshot("first")).unwrap();
    store.save("pane", &snapshot("second")).unwrap();
    assert_eq!(store.load("pane").unwrap().screen, "second");
    assert_eq!(files(&dir.path().join("screens")), 1);
}

#[test]
fn deleting_and_retaining_remove_screens_of_closed_panes() {
    let (dir, store) = store();
    for pane in ["kept", "closed", "gone"] {
        store.save(pane, &snapshot(pane)).unwrap();
    }
    store.delete("closed").unwrap();
    assert_eq!(store.load("closed"), None);
    // Deleting what is not there is not an error.
    store.delete("closed").unwrap();

    store.retain(["kept", "never saved"]).unwrap();
    assert!(store.load("kept").is_some());
    assert_eq!(store.load("gone"), None);
    assert_eq!(files(&dir.path().join("screens")), 1);

    store.clear().unwrap();
    assert_eq!(store.load("kept"), None);
    assert_eq!(files(&dir.path().join("screens")), 0);
}

#[test]
fn pane_ids_never_name_a_path() {
    let (dir, store) = store();
    store.save("../../escape", &snapshot("x")).unwrap();
    assert!(store.load("../../escape").is_some());
    assert!(!dir.path().join("escape").exists());
    assert_eq!(files(&dir.path().join("screens")), 1);
}

#[test]
fn the_oldest_screens_make_room_within_the_total_size() {
    let dir = tempfile::tempdir().unwrap();
    let store = ScreenSnapshots::new(dir.path().join("screens")).with_limit(3_500);
    let big = "x".repeat(900);
    for pane in ["one", "two", "three"] {
        store.save(pane, &snapshot(&big)).unwrap();
        // Distinct modification times on coarse file systems.
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    // Reading a screen counts as using it.
    assert!(store.load("one").is_some());
    store.save("four", &snapshot(&big)).unwrap();

    assert!(store.load("four").is_some(), "the newest screen is kept");
    assert!(store.load("one").is_some(), "a screen just read is kept");
    assert_eq!(
        store.load("two"),
        None,
        "the least recently used goes first"
    );
    assert!(store.load("three").is_some());
}

#[test]
fn a_screen_larger_than_the_limit_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let store = ScreenSnapshots::new(dir.path().join("screens")).with_limit(1_000);
    store.save("pane", &snapshot("small")).unwrap();
    assert!(store.save("pane", &snapshot(&"x".repeat(2_000))).is_err());
    assert_eq!(store.load("pane").unwrap().screen, "small");
}

#[test]
fn a_damaged_file_reads_as_no_screen_and_is_removed() {
    let (dir, store) = store();
    store.save("pane", &snapshot("fine")).unwrap();
    let screens = dir.path().join("screens");
    let path = std::fs::read_dir(&screens)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    std::fs::write(&path, b"{not json").unwrap();
    assert_eq!(store.load("pane"), None);
    assert!(!path.exists());
}

#[cfg(unix)]
#[test]
fn only_the_user_can_read_saved_screens() {
    use std::os::unix::fs::PermissionsExt;
    let (dir, store) = store();
    store
        .save("pane", &snapshot("secret shown on screen"))
        .unwrap();
    let screens = dir.path().join("screens");
    let mode =
        |path: &std::path::Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&screens), 0o700);
    for entry in std::fs::read_dir(&screens).unwrap() {
        assert_eq!(mode(&entry.unwrap().path()), 0o600);
    }
}
