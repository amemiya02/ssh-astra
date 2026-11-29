//! The folder Sync target (ADR 0003, "Sync targets"): one file, written only
//! if it is still at the revision the writer read, and conflicted copies left
//! by a folder sync service read as extra versions.

use std::fs;

use sshastra_core::sync::target::{FolderTarget, SyncTarget, SyncTargetError, SYNC_FILE_NAME};
use tempfile::TempDir;

#[tokio::test]
async fn an_empty_folder_holds_no_sync_file_and_the_first_write_creates_it() {
    let dir = TempDir::new().unwrap();
    let target = FolderTarget::new(dir.path());
    assert!(target.read().await.unwrap().is_none());

    let revision = target.write(b"first", None).await.unwrap();
    let read = target.read().await.unwrap().unwrap();
    assert_eq!(read.bytes, b"first");
    assert_eq!(read.revision, revision);
    assert!(read.others.is_empty());
    assert_eq!(fs::read(dir.path().join(SYNC_FILE_NAME)).unwrap(), b"first");
}

#[tokio::test]
async fn a_write_against_an_old_revision_is_a_conflict_and_changes_nothing() {
    let dir = TempDir::new().unwrap();
    let one = FolderTarget::new(dir.path());
    let two = FolderTarget::new(dir.path());
    let first = one.write(b"first", None).await.unwrap();
    two.write(b"second", Some(&first)).await.unwrap();

    assert!(matches!(
        one.write(b"stale", Some(&first)).await,
        Err(SyncTargetError::Conflict)
    ));
    assert!(matches!(
        one.write(b"stale", None).await,
        Err(SyncTargetError::Conflict)
    ));
    assert_eq!(one.read().await.unwrap().unwrap().bytes, b"second");
    let leftovers: Vec<_> = fs::read_dir(dir.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    assert_eq!(leftovers, vec![SYNC_FILE_NAME]);
}

#[tokio::test]
async fn conflicted_copies_are_read_as_others_and_removed_by_the_next_write() {
    let dir = TempDir::new().unwrap();
    let target = FolderTarget::new(dir.path());
    let revision = target.write(b"main", None).await.unwrap();
    let copy = "sshastra-sync (Laptop's conflicted copy).sshastra-backup";
    fs::write(dir.path().join(copy), b"copy").unwrap();
    fs::write(dir.path().join("notes.txt"), b"unrelated").unwrap();

    let read = target.read().await.unwrap().unwrap();
    assert_eq!(read.others, vec![b"copy".to_vec()]);

    target.write(b"merged", Some(&revision)).await.unwrap();
    assert!(!dir.path().join(copy).exists());
    assert!(dir.path().join("notes.txt").exists());
    assert!(target.read().await.unwrap().unwrap().others.is_empty());
}

#[tokio::test]
async fn a_missing_folder_is_not_found() {
    let dir = TempDir::new().unwrap();
    let target = FolderTarget::new(dir.path().join("gone"));
    assert!(matches!(
        target.read().await,
        Err(SyncTargetError::NotFound)
    ));
    assert!(matches!(
        target.write(b"x", None).await,
        Err(SyncTargetError::NotFound)
    ));
}
