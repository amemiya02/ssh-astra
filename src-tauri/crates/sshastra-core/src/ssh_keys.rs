//! The SSH keys in this computer's `~/.ssh`: listing them and creating new
//! ones. Only what may be shown leaves this module (names, public halves,
//! fingerprints, comments), never private key text or a passphrase.

use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use russh::keys::key::safe_rng;
use russh::keys::ssh_key::public::KeyData;
use russh::keys::ssh_key::{self, LineEnding};
use russh::keys::{Algorithm, HashAlg, PrivateKey, PublicKey};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::ssh::public_key_in;

/// Files over this are no key: private keys are a few KiB.
const KEY_FILE_LIMIT: u64 = 64 * 1024;

/// The longest name a new key file may have.
const MAX_NAME_LENGTH: usize = 64;

/// Files OpenSSH itself reads or writes in `~/.ssh`.
const OPENSSH_FILES: [&str; 6] = [
    "config",
    "known_hosts",
    "known_hosts.old",
    "authorized_keys",
    "environment",
    "rc",
];

/// The kinds of key the app creates.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SshKeyKind {
    Ed25519,
    Rsa4096,
}

/// A key to create. An empty passphrase means none.
pub struct NewSshKey {
    pub name: String,
    pub kind: SshKeyKind,
    pub comment: String,
    pub passphrase: Option<Zeroizing<String>>,
}

/// A private key file in the folder and its public half.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSshKey {
    /// The file's name, which identifies the key.
    pub name: String,
    /// `~/.ssh/<name>`, as a Host's key file is written.
    pub path: String,
    /// `None`, like the fingerprint and the public key, when the public half
    /// needs the passphrase and there is no `<name>.pub`.
    pub algorithm: Option<String>,
    pub fingerprint: Option<String>,
    /// One line; may be empty.
    pub comment: String,
    /// Whether the private key needs a passphrase.
    pub encrypted: bool,
    /// One `authorized_keys` line.
    pub public_key: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum KeyFolderError {
    #[error("this name cannot be used for a key file")]
    NameInvalid,
    #[error("{0} already exists in the key folder")]
    Exists(String),
    #[error("the key folder has no private key named {0}")]
    NotFound(String),
    #[error(transparent)]
    Io(#[from] io::Error),
}

/// The user's `.ssh` directory.
pub struct KeyFolder {
    dir: PathBuf,
}

impl KeyFolder {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The private keys in the folder, by name; none when it does not exist.
    /// A file that cannot be read or is no key is left out.
    pub fn list(&self) -> Result<Vec<LocalSshKey>, KeyFolderError> {
        let entries = match fs::read_dir(&self.dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error.into()),
        };
        let mut keys: Vec<_> = entries
            .filter_map(|entry| self.read(&entry.ok()?.file_name().into_string().ok()?))
            .collect();
        keys.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(keys)
    }

    /// The listed key called `name`. The name is only compared with the names
    /// of the folder's own files, so it can reach nothing outside it.
    pub fn find(&self, name: &str) -> Result<LocalSshKey, KeyFolderError> {
        self.list()?
            .into_iter()
            .find(|key| key.name == name)
            .ok_or_else(|| KeyFolderError::NotFound(name.to_owned()))
    }

    /// Makes a key pair, `<name>` (only this user can read it) and
    /// `<name>.pub`, and never replaces a file. Slow for RSA: call it off the
    /// async workers.
    pub fn create(&self, new: &NewSshKey) -> Result<LocalSshKey, KeyFolderError> {
        if !is_key_name(&new.name) {
            return Err(KeyFolderError::NameInvalid);
        }
        let public_name = format!("{}.pub", new.name);
        // `write_new` decides; this spares making a key for nothing.
        for name in [&new.name, &public_name] {
            if fs::symlink_metadata(self.dir.join(name)).is_ok() {
                return Err(KeyFolderError::Exists(name.clone()));
            }
        }
        let (private, public) = generate(new).map_err(io::Error::other)?;
        self.create_dir()?;
        self.write_new(&new.name, private.as_bytes(), true)?;
        if let Err(error) = self.write_new(&public_name, public.as_bytes(), false) {
            // This call made the private file, so nothing of the user's goes.
            let _ = fs::remove_file(self.dir.join(&new.name));
            return Err(error);
        }
        self.read(&new.name)
            .ok_or_else(|| io::Error::other("the new key cannot be read back").into())
    }

    /// The key in file `name`, or `None` if that is no private key.
    fn read(&self, name: &str) -> Option<LocalSshKey> {
        if name.contains(char::is_control) {
            return None;
        }
        let text = read_key_file(&self.dir.join(name)).filter(|text| is_private_key(text))?;
        let own = public_key_in(&text);
        let beside = read_key_file(&self.dir.join(format!("{name}.pub")))
            .and_then(|text| public_half(&text))
            .filter(|beside| {
                own.as_ref()
                    .is_none_or(|own| own.key_data() == beside.key_data())
            });
        // An encrypted key's comment is encrypted too; the `.pub` has it.
        let comment = [&beside, &own]
            .into_iter()
            .flatten()
            .map(|key| one_line(key.comment().as_str_lossy()))
            .find(|comment| !comment.is_empty())
            .unwrap_or_default();
        let key = own.or(beside).map(|mut key| {
            key.set_comment(comment.as_str());
            key
        });
        Some(LocalSshKey {
            name: name.to_owned(),
            path: format!("~/.ssh/{name}"),
            algorithm: key.as_ref().map(|key| key.algorithm().as_str().to_owned()),
            fingerprint: key
                .as_ref()
                .map(|key| key.fingerprint(HashAlg::Sha256).to_string()),
            comment,
            encrypted: is_encrypted(&text),
            public_key: key.and_then(|key| key.to_openssh().ok()),
        })
    }

    fn create_dir(&self) -> io::Result<()> {
        let mut builder = DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&self.dir)
    }

    /// Writes a file that must not exist yet; a `private` one is closed to
    /// other users from its first byte.
    fn write_new(&self, name: &str, contents: &[u8], private: bool) -> Result<(), KeyFolderError> {
        let path = self.dir.join(name);
        let mut file = create_new(&path, private).map_err(|error| match error.kind() {
            io::ErrorKind::AlreadyExists => KeyFolderError::Exists(name.to_owned()),
            _ => error.into(),
        })?;
        file.write_all(contents)
            .and_then(|()| file.sync_all())
            .map_err(|error| {
                let _ = fs::remove_file(&path);
                error.into()
            })
    }
}

#[cfg(unix)]
fn create_new(path: &Path, private: bool) -> io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(if private { 0o600 } else { 0o644 })
        .open(path)
}

#[cfg(windows)]
fn create_new(path: &Path, private: bool) -> io::Result<File> {
    if private {
        return crate::windows_access::create_private_file(path);
    }
    OpenOptions::new().write(true).create_new(true).open(path)
}

/// Whether a new key may be called this: a plain file name on every system
/// that is not one of OpenSSH's own files.
fn is_key_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    (1..=MAX_NAME_LENGTH).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        && !name.starts_with(['.', '-'])
        && !name.ends_with('.')
        && !lower.ends_with(".pub")
        && !OPENSSH_FILES.contains(&lower.as_str())
        && !is_windows_device(&lower)
}

/// Windows opens a device for these names, whatever extension follows.
fn is_windows_device(lower: &str) -> bool {
    let stem = lower.split('.').next().unwrap_or_default();
    matches!(stem, "con" | "prn" | "aux" | "nul")
        || ["com", "lpt"].iter().any(|port| {
            stem.strip_prefix(port)
                .is_some_and(|n| n.len() == 1 && n.as_bytes()[0].is_ascii_digit())
        })
}

/// The texts of the private and the public key file.
fn generate(new: &NewSshKey) -> Result<(Zeroizing<String>, String), ssh_key::Error> {
    let mut rng = safe_rng();
    let algorithm = match new.kind {
        SshKeyKind::Ed25519 => Algorithm::Ed25519,
        // The crate makes RSA keys of 4096 bits.
        SshKeyKind::Rsa4096 => Algorithm::Rsa { hash: None },
    };
    let mut key = PrivateKey::random(&mut rng, algorithm)?;
    key.set_comment(one_line(&new.comment));
    // Encrypting drops the comment from the public half.
    let public = key.public_key().to_openssh()? + "\n";
    if let Some(passphrase) = new.passphrase.as_ref().filter(|p| !p.is_empty()) {
        key = key.encrypt(&mut rng, passphrase.as_bytes())?;
    }
    Ok((key.to_openssh(LineEnding::LF)?, public))
}

/// The text of a regular file small enough to be a key.
fn read_key_file(path: &Path) -> Option<Zeroizing<String>> {
    // Looked at before opening: opening a named pipe would wait for a writer.
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > KEY_FILE_LIMIT {
        return None;
    }
    // Room for all of it, so growing leaves no copy of the key behind.
    let mut text = Zeroizing::new(String::with_capacity(metadata.len() as usize + 1));
    File::open(path)
        .ok()?
        .take(KEY_FILE_LIMIT)
        .read_to_string(&mut text)
        .ok()?;
    Some(text)
}

/// Whether this is an OpenSSH, PEM or PuTTY private key.
fn is_private_key(text: &str) -> bool {
    text.trim_start().starts_with("PuTTY-User-Key-File-")
        || text.lines().any(|line| {
            line.starts_with("-----BEGIN ") && line.trim_end().ends_with("PRIVATE KEY-----")
        })
}

fn is_encrypted(text: &str) -> bool {
    if let Ok(key) = PrivateKey::from_openssh(text.trim()) {
        return key.is_encrypted();
    }
    text.lines().map(str::trim_end).any(|line| {
        line == "-----BEGIN ENCRYPTED PRIVATE KEY-----"
            || line == "Proc-Type: 4,ENCRYPTED"
            || line
                .strip_prefix("Encryption: ")
                .is_some_and(|cipher| cipher != "none")
    })
}

/// The key in the text of a `.pub` file; a certificate is no key to install.
fn public_half(text: &str) -> Option<PublicKey> {
    let line = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with('#'))?;
    PublicKey::from_openssh(line)
        .ok()
        .filter(|key| !matches!(key.key_data(), KeyData::Certificate(_)))
}

/// A comment as one line of plain text.
fn one_line(comment: &str) -> String {
    comment
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .to_owned()
}
