//! The encrypted container of a Backup and of the Sync target's file
//! (ADR 0003): a fixed 52-byte header, then AES-256-GCM ciphertext over the
//! payload with the whole header as associated data. The key comes from
//! Argon2id with fixed parameters; a reader refuses any other value before
//! deriving a key.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::{Algorithm, Argon2, Params, Version};
use zeroize::Zeroizing;

/// The header's length; the ciphertext starts here.
pub const HEADER_LEN: usize = 52;
/// Larger files are refused before decrypting.
pub const MAX_FILE_SIZE: usize = 16 * 1024 * 1024;
/// The shortest passphrase a new Backup accepts, in characters.
pub const MIN_PASSPHRASE_CHARS: usize = 8;

const MAGIC: &[u8; 8] = b"SSHASTRA";
const CONTAINER_VERSION: u16 = 1;
const KDF_ARGON2ID: u8 = 1;
const MEMORY_KIB: u32 = 65_536;
const ITERATIONS: u32 = 3;
const LANES: u32 = 4;
const CIPHER_AES_256_GCM: u8 = 1;
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 12;
const TAG_LEN: usize = 16;
const KEY_LEN: usize = 32;

#[derive(Debug, thiserror::Error)]
pub enum ContainerError {
    #[error("not an SSH Astra Backup")]
    NotABackup,
    #[error("the Backup was made by a newer SSH Astra")]
    NewerVersion,
    #[error("the Backup uses settings this version does not accept")]
    Unsupported,
    #[error("the Backup is larger than 16 MiB")]
    TooLarge,
    /// AES-GCM cannot tell a wrong passphrase from a damaged file.
    #[error("wrong passphrase or damaged file")]
    WrongPassphraseOrDamaged,
    #[error("the passphrase needs at least {MIN_PASSPHRASE_CHARS} characters")]
    PassphraseTooShort,
    #[error("could not get random bytes: {0}")]
    Random(String),
}

/// A key derived from a passphrase and the salt it was derived with.
pub struct Key {
    salt: [u8; SALT_LEN],
    key: Zeroizing<[u8; KEY_LEN]>,
}

impl Key {
    /// A key for a new file: a fresh salt. The passphrase needs at least
    /// [`MIN_PASSPHRASE_CHARS`] characters.
    pub fn create(passphrase: &str) -> Result<Self, ContainerError> {
        if passphrase.chars().count() < MIN_PASSPHRASE_CHARS {
            return Err(ContainerError::PassphraseTooShort);
        }
        let mut salt = [0; SALT_LEN];
        random(&mut salt)?;
        Ok(Self::derive(passphrase, salt))
    }

    /// The key for `salt` (e.g. the salt of a file already written).
    pub fn derive(passphrase: &str, salt: [u8; SALT_LEN]) -> Self {
        let passphrase = Zeroizing::new(passphrase.as_bytes().to_vec());
        let params = Params::new(MEMORY_KIB, ITERATIONS, LANES, Some(KEY_LEN))
            .expect("the fixed Argon2id parameters are valid");
        let mut key = Zeroizing::new([0; KEY_LEN]);
        Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
            .hash_password_into(&passphrase, &salt, key.as_mut())
            .expect("a 16-byte salt and a 32-byte key are valid");
        Self { salt, key }
    }

    pub fn salt(&self) -> [u8; SALT_LEN] {
        self.salt
    }

    /// The whole file: header, then the payload encrypted under a fresh nonce.
    pub fn seal(&self, payload: &[u8]) -> Result<Vec<u8>, ContainerError> {
        if payload.len() > MAX_FILE_SIZE.saturating_sub(HEADER_LEN + TAG_LEN) {
            return Err(ContainerError::TooLarge);
        }
        let mut nonce = [0; NONCE_LEN];
        random(&mut nonce)?;
        let header = header(&self.salt, &nonce);
        let ciphertext = self
            .cipher()
            .encrypt(
                &Nonce::from(nonce),
                Payload {
                    msg: payload,
                    aad: &header,
                },
            )
            .map_err(|_| ContainerError::Unsupported)?;
        let mut file = Vec::with_capacity(HEADER_LEN + ciphertext.len());
        file.extend_from_slice(&header);
        file.extend_from_slice(&ciphertext);
        Ok(file)
    }

    /// The payload of `file`, which must have been sealed with this key's salt.
    pub fn open(&self, file: &[u8]) -> Result<Zeroizing<Vec<u8>>, ContainerError> {
        let header = Header::read(file)?;
        if header.salt != self.salt {
            return Err(ContainerError::WrongPassphraseOrDamaged);
        }
        self.decrypt(&header, file)
    }

    fn decrypt(&self, header: &Header, file: &[u8]) -> Result<Zeroizing<Vec<u8>>, ContainerError> {
        self.cipher()
            .decrypt(
                &Nonce::from(header.nonce),
                Payload {
                    msg: &file[HEADER_LEN..],
                    aad: &file[..HEADER_LEN],
                },
            )
            .map(Zeroizing::new)
            .map_err(|_| ContainerError::WrongPassphraseOrDamaged)
    }

    fn cipher(&self) -> Aes256Gcm {
        Aes256Gcm::new_from_slice(self.key.as_ref()).expect("the key is 32 bytes")
    }
}

/// Encrypts `payload` as a new Backup file under `passphrase`.
pub fn seal(passphrase: &str, payload: &[u8]) -> Result<Vec<u8>, ContainerError> {
    Key::create(passphrase)?.seal(payload)
}

/// The payload of a Backup file. Everything in the header is checked before
/// a key is derived.
pub fn open(passphrase: &str, file: &[u8]) -> Result<Zeroizing<Vec<u8>>, ContainerError> {
    let header = Header::read(file)?;
    Key::derive(passphrase, header.salt).decrypt(&header, file)
}

/// The salt of a Backup file, after the same header checks as [`open`].
pub fn salt_of(file: &[u8]) -> Result<[u8; SALT_LEN], ContainerError> {
    Header::read(file).map(|header| header.salt)
}

struct Header {
    salt: [u8; SALT_LEN],
    nonce: [u8; NONCE_LEN],
}

impl Header {
    fn read(file: &[u8]) -> Result<Self, ContainerError> {
        if file.len() > MAX_FILE_SIZE {
            return Err(ContainerError::TooLarge);
        }
        if file.len() < HEADER_LEN + TAG_LEN || &file[..8] != MAGIC {
            return Err(ContainerError::NotABackup);
        }
        let u32_at = |at: usize| u32::from_le_bytes(file[at..at + 4].try_into().unwrap());
        if u16::from_le_bytes([file[8], file[9]]) != CONTAINER_VERSION {
            return Err(ContainerError::NewerVersion);
        }
        if file[10] != KDF_ARGON2ID
            || u32_at(11) != MEMORY_KIB
            || u32_at(15) != ITERATIONS
            || u32_at(19) != LANES
            || file[39] != CIPHER_AES_256_GCM
        {
            return Err(ContainerError::Unsupported);
        }
        Ok(Self {
            salt: file[23..39].try_into().unwrap(),
            nonce: file[40..52].try_into().unwrap(),
        })
    }
}

fn header(salt: &[u8; SALT_LEN], nonce: &[u8; NONCE_LEN]) -> [u8; HEADER_LEN] {
    let mut header = [0; HEADER_LEN];
    header[..8].copy_from_slice(MAGIC);
    header[8..10].copy_from_slice(&CONTAINER_VERSION.to_le_bytes());
    header[10] = KDF_ARGON2ID;
    header[11..15].copy_from_slice(&MEMORY_KIB.to_le_bytes());
    header[15..19].copy_from_slice(&ITERATIONS.to_le_bytes());
    header[19..23].copy_from_slice(&LANES.to_le_bytes());
    header[23..39].copy_from_slice(salt);
    header[39] = CIPHER_AES_256_GCM;
    header[40..52].copy_from_slice(nonce);
    header
}

fn random(buffer: &mut [u8]) -> Result<(), ContainerError> {
    getrandom::fill(buffer).map_err(|e| ContainerError::Random(e.to_string()))
}
