//! The SSH keys in `~/.ssh` ([`KeyFolder`]), on real files in temp folders.

mod support;

use std::fs;
use std::path::Path;

use russh::keys::{decode_secret_key, HashAlg, PublicKey};
use sshastra_core::ssh_keys::{KeyFolder, KeyFolderError, LocalSshKey, NewSshKey, SshKeyKind};
use zeroize::Zeroizing;

const PASSPHRASE: &str = "a passphrase, not a secret";

fn new_key(name: &str) -> NewSshKey {
    NewSshKey {
        name: name.into(),
        kind: SshKeyKind::Ed25519,
        comment: "me@desk".into(),
        passphrase: None,
    }
}

fn names(folder: &KeyFolder) -> Vec<String> {
    let keys = folder.list().unwrap();
    keys.into_iter().map(|key| key.name).collect()
}

/// Checks both files of a new key against what the folder says about it.
fn assert_usable(dir: &Path, key: &LocalSshKey, passphrase: Option<&str>) {
    let private = fs::read_to_string(dir.join(&key.name)).unwrap();
    let private = decode_secret_key(&private, passphrase).unwrap();
    let public = fs::read_to_string(dir.join(format!("{}.pub", key.name))).unwrap();
    assert_eq!(public.trim_end(), key.public_key.as_deref().unwrap());
    let public = PublicKey::from_openssh(public.trim_end()).unwrap();
    assert_eq!(private.public_key().key_data(), public.key_data());
    assert_eq!(
        key.fingerprint,
        Some(public.fingerprint(HashAlg::Sha256).to_string())
    );
    assert_eq!(key.algorithm.as_deref(), Some(public.algorithm().as_str()));
}

#[test]
fn a_created_key_is_listed_and_usable() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join(".ssh");
    let folder = KeyFolder::new(&dir);
    assert_eq!(folder.list().unwrap(), []);

    let plain = folder.create(&new_key("id_work")).unwrap();
    assert_eq!(plain.path, "~/.ssh/id_work");
    assert_eq!(plain.algorithm.as_deref(), Some("ssh-ed25519"));
    assert_eq!(plain.comment, "me@desk");
    assert!(!plain.encrypted);
    assert_usable(&dir, &plain, None);

    let protected = folder
        .create(&NewSshKey {
            passphrase: Some(Zeroizing::new(PASSPHRASE.into())),
            ..new_key("id_safe")
        })
        .unwrap();
    assert!(protected.encrypted);
    assert_eq!(protected.comment, "me@desk");
    let private = fs::read_to_string(dir.join("id_safe")).unwrap();
    assert!(decode_secret_key(&private, None).is_err());
    assert!(decode_secret_key(&private, Some("another")).is_err());
    assert_usable(&dir, &protected, Some(PASSPHRASE));

    assert_eq!(folder.list().unwrap(), [protected.clone(), plain]);
    assert_eq!(folder.find("id_safe").unwrap(), protected);
}

/// A folder outside the user's profile may let everyone in.
#[cfg(windows)]
#[test]
fn a_new_private_key_does_not_take_its_folders_access_rules() {
    let rules = |path: &Path| {
        let output = std::process::Command::new("icacls")
            .arg(path)
            .output()
            .unwrap();
        String::from_utf8_lossy(&output.stdout).into_owned()
    };
    let dir = tempfile::tempdir().unwrap();
    // *S-1-1-0 is Everyone.
    let opened = std::process::Command::new("icacls")
        .arg(dir.path())
        .args(["/grant", "*S-1-1-0:(OI)(CI)(F)"])
        .output()
        .unwrap();
    assert!(opened.status.success());
    KeyFolder::new(dir.path())
        .create(&new_key("id_work"))
        .unwrap();

    let private = rules(&dir.path().join("id_work"));
    assert!(!private.contains("(I)"), "{private}");
    // This user, the system and administrators.
    assert_eq!(private.matches("(F)").count(), 3, "{private}");
    let public = rules(&dir.path().join("id_work.pub"));
    assert!(public.contains("(I)"), "{public}");
}

#[test]
fn an_rsa_key_has_4096_bits() {
    let dir = tempfile::tempdir().unwrap();
    let key = KeyFolder::new(dir.path())
        .create(&NewSshKey {
            kind: SshKeyKind::Rsa4096,
            passphrase: Some(Zeroizing::new(PASSPHRASE.into())),
            ..new_key("id_rsa")
        })
        .unwrap();
    assert_eq!(key.algorithm.as_deref(), Some("ssh-rsa"));
    assert_usable(dir.path(), &key, Some(PASSPHRASE));
    let public = PublicKey::from_openssh(key.public_key.as_deref().unwrap()).unwrap();
    assert_eq!(public.key_data().rsa().unwrap().key_size(), 4096);
}

#[test]
fn an_empty_passphrase_means_none_and_a_comment_stays_on_its_line() {
    let dir = tempfile::tempdir().unwrap();
    let key = KeyFolder::new(dir.path())
        .create(&NewSshKey {
            comment: " me\r\nssh-ed25519 AAAA\u{7} 桌面 ".into(),
            passphrase: Some(Zeroizing::new(String::new())),
            ..new_key("id_work")
        })
        .unwrap();
    assert!(!key.encrypted);
    assert_eq!(key.comment, "messh-ed25519 AAAA 桌面");
    assert_eq!(key.public_key.as_deref().unwrap().lines().count(), 1);
    assert_usable(dir.path(), &key, None);
}

#[test]
fn creating_never_replaces_a_file() {
    let dir = tempfile::tempdir().unwrap();
    let folder = KeyFolder::new(dir.path());
    fs::write(dir.path().join("taken"), "mine").unwrap();
    fs::write(dir.path().join("half.pub"), "mine too").unwrap();
    for (name, file) in [("taken", "taken"), ("half", "half.pub")] {
        match folder.create(&new_key(name)) {
            Err(KeyFolderError::Exists(taken)) => assert_eq!(taken, file),
            other => panic!("{name}: {other:?}"),
        }
    }
    assert_eq!(fs::read(dir.path().join("taken")).unwrap(), b"mine");
    assert_eq!(fs::read(dir.path().join("half.pub")).unwrap(), b"mine too");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
}

#[test]
fn a_new_key_needs_a_plain_file_name() {
    let dir = tempfile::tempdir().unwrap();
    let folder = KeyFolder::new(dir.path().join(".ssh"));
    let long = "k".repeat(65);
    for name in [
        "",
        ".hidden",
        "-oProxyCommand",
        "..",
        "../id",
        "a/b",
        "a\\b",
        "C:id",
        "two words",
        "id\n",
        "clé",
        "id.pub",
        "id.PUB",
        "id.",
        "config",
        "Known_Hosts",
        "known_hosts.old",
        "authorized_keys",
        "environment",
        "rc",
        "con",
        "NUL",
        "Com1.key",
        "lpt9",
        long.as_str(),
    ] {
        assert!(
            matches!(
                folder.create(&new_key(name)),
                Err(KeyFolderError::NameInvalid)
            ),
            "{name:?}"
        );
    }
    assert!(!dir.path().join(".ssh").exists());

    let longest = "k".repeat(64);
    for name in ["id_ed25519", "work-2026.key", "com", "com10", &longest] {
        folder.create(&new_key(name)).unwrap();
    }
}

#[test]
fn a_name_only_reaches_the_folders_own_keys() {
    let home = tempfile::tempdir().unwrap();
    KeyFolder::new(home.path())
        .create(&new_key("outside"))
        .unwrap();
    let folder = KeyFolder::new(home.path().join(".ssh"));
    folder.create(&new_key("inside")).unwrap();
    let absolute = home.path().join("outside");
    for name in [
        "",
        "missing",
        "inside.pub",
        "../outside",
        "../.ssh/inside",
        "./inside",
        absolute.to_str().unwrap(),
    ] {
        assert!(
            matches!(folder.find(name), Err(KeyFolderError::NotFound(_))),
            "{name}"
        );
    }
}

#[test]
fn reads_every_key_format_and_what_needs_the_passphrase_from_the_pub_file() {
    let dir = tempfile::tempdir().unwrap();
    let copy = |fixture: &str, name: &str| {
        fs::copy(support::key(fixture), dir.path().join(name)).unwrap();
    };
    copy("id_ed25519", "openssh");
    copy("id_ed25519_passphrase", "openssh-protected");
    copy("id_rsa_pem", "pem");
    let folder = KeyFolder::new(dir.path());

    let key = folder.find("openssh").unwrap();
    assert!(!key.encrypted && key.public_key.is_some());
    // The public half is in the clear, only the private one is encrypted.
    let key = folder.find("openssh-protected").unwrap();
    assert!(key.encrypted && key.public_key.is_some());
    let pem = folder.find("pem").unwrap();
    assert_eq!(pem.algorithm.as_deref(), Some("ssh-rsa"));
    assert!(!pem.encrypted);

    // Nothing in this envelope is readable without its passphrase.
    let locked =
        "-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIB\n-----END ENCRYPTED PRIVATE KEY-----\n";
    fs::write(dir.path().join("locked"), locked).unwrap();
    let key = folder.find("locked").unwrap();
    assert!(key.encrypted);
    assert_eq!((key.algorithm, key.fingerprint), (None, None));
    assert_eq!((key.public_key, key.comment.as_str()), (None, ""));
    let public = format!("# mine\r\n{} the old one\r\n", pem.public_key.unwrap());
    fs::write(dir.path().join("locked.pub"), public).unwrap();
    let key = folder.find("locked").unwrap();
    assert_eq!(key.fingerprint, pem.fingerprint);
    assert_eq!(key.comment, "the old one");
}

#[test]
fn putty_keys_are_listed_with_their_public_half() {
    let dir = tempfile::tempdir().unwrap();
    let folder = KeyFolder::new(dir.path());
    let fixtures = fs::read_dir(support::key("id_ed25519").parent().unwrap()).unwrap();
    let mut protected = 0;
    for fixture in fixtures.map(|entry| entry.unwrap().path()) {
        if fixture
            .extension()
            .is_none_or(|extension| extension != "ppk")
        {
            continue;
        }
        let name = fixture.file_name().unwrap().to_str().unwrap();
        fs::copy(&fixture, dir.path().join(name)).unwrap();
        let key = folder.find(name).unwrap();
        // A damaged file is listed as a key whose public half is unknown.
        assert_eq!(key.public_key.is_none(), name.starts_with("malformed"));
        let text = fs::read_to_string(&fixture).unwrap();
        assert_eq!(key.encrypted, !text.contains("Encryption: none"), "{name}");
        protected += usize::from(key.encrypted);
    }
    assert!(protected > 0);
}

#[test]
fn a_pub_file_of_another_key_is_not_believed() {
    let dir = tempfile::tempdir().unwrap();
    let folder = KeyFolder::new(dir.path());
    let key = folder.create(&new_key("id_work")).unwrap();
    folder
        .create(&NewSshKey {
            comment: "someone else".into(),
            ..new_key("other")
        })
        .unwrap();
    fs::copy(dir.path().join("other.pub"), dir.path().join("id_work.pub")).unwrap();
    assert_eq!(folder.find("id_work").unwrap(), key);
}

#[test]
fn odd_files_do_not_hide_the_keys() {
    let dir = tempfile::tempdir().unwrap();
    let folder = KeyFolder::new(dir.path());
    folder.create(&new_key("id_work")).unwrap();
    let write = |name: &str, bytes: &[u8]| fs::write(dir.path().join(name), bytes).unwrap();
    write("config", b"Host web\n  IdentityFile ~/.ssh/id_work\n");
    write("known_hosts", b"web ssh-ed25519 AAAA\n");
    write("empty", b"");
    write("binary", &[0, 159, 146, 150]);
    let mut huge = b"-----BEGIN OPENSSH PRIVATE KEY-----\n".to_vec();
    huge.resize(65 * 1024, b'A');
    write("huge", &huge);
    fs::create_dir(dir.path().join("folder")).unwrap();
    // Damaged, but its owner should see that it is there.
    write(
        "broken",
        b"-----BEGIN OPENSSH PRIVATE KEY-----\n!\n-----END OPENSSH PRIVATE KEY-----\n",
    );
    assert_eq!(names(&folder), ["broken", "id_work"]);
    assert_eq!(folder.find("broken").unwrap().public_key, None);
}

#[cfg(unix)]
#[test]
fn only_the_user_can_read_a_new_private_key() {
    use std::os::unix::fs::PermissionsExt;

    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join(".ssh");
    KeyFolder::new(&dir).create(&new_key("id_work")).unwrap();
    let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&dir), 0o700);
    assert_eq!(mode(&dir.join("id_work")), 0o600);
    // Whatever the umask took away, nobody else may write it.
    assert_eq!(mode(&dir.join("id_work.pub")) & 0o022, 0);
}

#[cfg(unix)]
#[test]
fn a_named_pipe_does_not_hold_up_the_list() {
    let dir = tempfile::tempdir().unwrap();
    let folder = KeyFolder::new(dir.path());
    folder.create(&new_key("id_work")).unwrap();
    let made = std::process::Command::new("mkfifo")
        .arg(dir.path().join("pipe"))
        .status()
        .unwrap();
    assert!(made.success());
    assert_eq!(names(&folder), ["id_work"]);
}
