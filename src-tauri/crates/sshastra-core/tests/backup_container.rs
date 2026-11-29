//! The encrypted Backup container (ADR 0003): what a reader accepts and refuses.

use sshastra_core::sync::container::{self, ContainerError, HEADER_LEN, MAX_FILE_SIZE};

const PASSPHRASE: &str = "correct horse battery";

fn sealed(payload: &[u8]) -> Vec<u8> {
    container::seal(PASSPHRASE, payload).unwrap()
}

#[test]
fn a_sealed_payload_opens_with_its_passphrase() {
    let file = sealed(b"{\"hello\":1}");
    assert_eq!(&file[..8], b"SSHASTRA");
    assert_eq!(
        container::open(PASSPHRASE, &file).unwrap().as_slice(),
        b"{\"hello\":1}"
    );
}

#[test]
fn the_header_holds_the_fixed_parameters() {
    let file = sealed(b"x");
    assert_eq!(&file[8..10], &1u16.to_le_bytes());
    assert_eq!(file[10], 1);
    assert_eq!(&file[11..15], &65536u32.to_le_bytes());
    assert_eq!(&file[15..19], &3u32.to_le_bytes());
    assert_eq!(&file[19..23], &4u32.to_le_bytes());
    assert_eq!(file[39], 1);
    // The plaintext and the 16-byte tag follow the 52-byte header.
    assert_eq!(file.len(), HEADER_LEN + 1 + 16);
}

#[test]
fn every_export_draws_a_fresh_salt_and_nonce() {
    let a = sealed(b"same");
    let b = sealed(b"same");
    assert_ne!(a[23..39], b[23..39], "salt");
    assert_ne!(a[40..52], b[40..52], "nonce");
    assert_ne!(a[52..], b[52..]);
}

#[test]
fn a_wrong_passphrase_is_refused() {
    let file = sealed(b"secret data");
    assert!(matches!(
        container::open("wrong passphrase", &file),
        Err(ContainerError::WrongPassphraseOrDamaged)
    ));
}

#[test]
fn a_changed_ciphertext_byte_is_refused() {
    let mut file = sealed(b"secret data");
    let last = file.len() - 1;
    file[last] ^= 1;
    assert!(matches!(
        container::open(PASSPHRASE, &file),
        Err(ContainerError::WrongPassphraseOrDamaged)
    ));
    let mut file = sealed(b"secret data");
    file[HEADER_LEN] ^= 0x80;
    assert!(matches!(
        container::open(PASSPHRASE, &file),
        Err(ContainerError::WrongPassphraseOrDamaged)
    ));
}

#[test]
fn a_changed_salt_or_nonce_fails_authentication() {
    for offset in [23, 38, 40, 51] {
        let mut file = sealed(b"secret data");
        file[offset] ^= 1;
        assert!(
            matches!(
                container::open(PASSPHRASE, &file),
                Err(ContainerError::WrongPassphraseOrDamaged)
            ),
            "byte {offset}"
        );
    }
}

#[test]
fn changed_key_derivation_parameters_are_refused_before_deriving() {
    // Memory, iterations and lanes; a smaller value would be cheaper to attack,
    // a larger one would make the reader spend unbounded memory or time.
    for (offset, value) in [
        (11, 1024u32),
        (11, u32::MAX),
        (15, 1),
        (15, 1000),
        (19, 1),
        (19, 64),
    ] {
        let mut file = sealed(b"x");
        file[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
        assert!(
            matches!(
                container::open(PASSPHRASE, &file),
                Err(ContainerError::Unsupported)
            ),
            "offset {offset} = {value}"
        );
    }
    let mut file = sealed(b"x");
    file[10] = 2; // KDF
    assert!(matches!(
        container::open(PASSPHRASE, &file),
        Err(ContainerError::Unsupported)
    ));
    let mut file = sealed(b"x");
    file[39] = 2; // cipher
    assert!(matches!(
        container::open(PASSPHRASE, &file),
        Err(ContainerError::Unsupported)
    ));
}

#[test]
fn a_newer_container_version_is_refused() {
    let mut file = sealed(b"x");
    file[8..10].copy_from_slice(&2u16.to_le_bytes());
    assert!(matches!(
        container::open(PASSPHRASE, &file),
        Err(ContainerError::NewerVersion)
    ));
}

#[test]
fn other_files_are_not_backups() {
    for bytes in [&b""[..], b"SSHASTRA", b"{\"format\":\"sshastra-hosts\"}"] {
        assert!(matches!(
            container::open(PASSPHRASE, bytes),
            Err(ContainerError::NotABackup)
        ));
    }
    let mut file = sealed(b"x");
    file[0] = b'X';
    assert!(matches!(
        container::open(PASSPHRASE, &file),
        Err(ContainerError::NotABackup)
    ));
    // A header with no room for a tag.
    let file = sealed(b"x");
    assert!(matches!(
        container::open(PASSPHRASE, &file[..HEADER_LEN + 8]),
        Err(ContainerError::NotABackup)
    ));
}

#[test]
fn an_oversized_file_is_refused_before_decrypting() {
    let mut file = sealed(b"x");
    file.resize(MAX_FILE_SIZE + 1, 0);
    assert!(matches!(
        container::open(PASSPHRASE, &file),
        Err(ContainerError::TooLarge)
    ));
}

#[test]
fn a_short_passphrase_cannot_create_a_backup() {
    assert!(matches!(
        container::seal("1234567", b"x"),
        Err(ContainerError::PassphraseTooShort)
    ));
    // Eight characters, not bytes.
    assert!(container::seal("口令口令口令口令", b"x").is_ok());
}
