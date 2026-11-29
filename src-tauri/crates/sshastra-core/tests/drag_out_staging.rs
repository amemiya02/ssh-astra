//! Staged drag out (ADR 0008): remote files are downloaded into a folder of
//! this run before the system drag starts, and that folder goes the way of
//! every run folder.

use std::path::PathBuf;

use sshastra_core::files::DragStaging;
use sshastra_core::run_folder::RunFolder;

#[test]
fn a_new_run_deletes_ended_runs_and_keeps_live_ones() {
    let base = tempfile::tempdir().unwrap();
    let crashed = base.path().join("1-crashed");
    std::fs::create_dir_all(crashed.join("stage")).unwrap();
    std::fs::write(crashed.join(".lock"), "").unwrap();
    let unmarked = base.path().join("2-unmarked");
    std::fs::create_dir_all(&unmarked).unwrap();

    let live = RunFolder::start(base.path()).unwrap();
    let second = RunFolder::start(base.path()).unwrap();

    assert!(!crashed.exists());
    assert!(!unmarked.exists());
    assert!(live.path().exists());
    assert!(second.path().starts_with(base.path()));
    assert_ne!(live.path(), second.path());

    second.close();
    assert!(!second.path().exists());
    assert!(live.path().exists());
}

#[test]
fn each_staged_drag_gets_an_empty_folder_and_drags_what_it_holds() {
    let base = tempfile::tempdir().unwrap();
    let staging = DragStaging::new(RunFolder::start(base.path()).unwrap());

    let (first, folder) = staging.create().unwrap();
    let (second, other) = staging.create().unwrap();
    assert_ne!(first, second);
    assert_ne!(folder, other);
    assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0);

    std::fs::write(folder.join("b.txt"), "b").unwrap();
    std::fs::create_dir(folder.join("a folder")).unwrap();
    std::fs::write(folder.join("a folder").join("inner"), "i").unwrap();
    let items: Vec<PathBuf> = staging.items(first).unwrap();
    assert_eq!(items, vec![folder.join("a folder"), folder.join("b.txt")]);
    assert!(items.iter().all(|item| item.is_absolute()));

    // Nothing downloaded: nothing to drag.
    assert!(staging.items(second).unwrap().is_empty());

    staging.discard(first);
    assert!(!folder.exists());
    assert!(staging.items(first).is_none());
    assert!(other.exists());
}

#[test]
fn closing_deletes_every_staged_drag_with_the_run_folder() {
    let base = tempfile::tempdir().unwrap();
    let staging = DragStaging::new(RunFolder::start(base.path()).unwrap());
    let (_, folder) = staging.create().unwrap();
    std::fs::write(folder.join("file"), "x").unwrap();

    staging.close();

    assert!(!folder.exists());
    assert_eq!(std::fs::read_dir(base.path()).unwrap().count(), 0);
    assert!(staging.create().is_err());
}
