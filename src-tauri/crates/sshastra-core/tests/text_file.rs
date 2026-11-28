//! Saving a Terminal's screen as a text file (`text_file::save_text`).

use std::fs;

use sshastra_core::text_file::save_text;

#[test]
fn saves_the_text_and_replaces_an_existing_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("screen.txt");
    fs::write(&path, "an older, longer file").unwrap();

    save_text(&path, "$ ls\na b\n").unwrap();

    assert_eq!(fs::read_to_string(&path).unwrap(), "$ ls\na b\n");
    // Nothing is left beside it.
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[cfg(unix)]
#[test]
fn a_new_file_is_readable_by_its_owner_only() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("screen.txt");

    save_text(&path, "secret output\n").unwrap();

    let mode = fs::metadata(&path).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600);
}

#[test]
fn fails_when_the_folder_cannot_hold_the_file() {
    let dir = tempfile::tempdir().unwrap();
    let blocker = dir.path().join("file");
    fs::write(&blocker, "").unwrap();

    assert!(save_text(&blocker.join("screen.txt"), "text").is_err());
}
