//! Which SSH algorithms a Host offers, and what to tell the user when the
//! server shares none of one kind with it.
//!
//! Older algorithms (SHA-1 key exchange and host keys, CBC ciphers) are
//! offered only to Hosts with `allow_legacy_algorithms`, after every modern
//! one. A negotiation failure that turning them on would fix says so
//! ([`ConnectError::NoCommonAlgorithm`] with `legacy_fix`); nothing ever
//! turns them on by itself.

use std::fmt;

use russh::keys::Algorithm;
use russh::{cipher, kex, Preferred};
use serde::Serialize;

use super::ConnectError;
use crate::hosts::Host;

/// The part of the SSH handshake that found no common algorithm.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AlgorithmKind {
    Kex,
    HostKey,
    Cipher,
    Mac,
    Compression,
}

impl fmt::Display for AlgorithmKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Kex => "key exchange",
            Self::HostKey => "host key",
            Self::Cipher => "cipher",
            Self::Mac => "MAC",
            Self::Compression => "compression",
        })
    }
}

impl From<&russh::AlgorithmKind> for AlgorithmKind {
    fn from(kind: &russh::AlgorithmKind) -> Self {
        match kind {
            russh::AlgorithmKind::Kex => Self::Kex,
            russh::AlgorithmKind::Key => Self::HostKey,
            russh::AlgorithmKind::Cipher => Self::Cipher,
            russh::AlgorithmKind::Mac => Self::Mac,
            russh::AlgorithmKind::Compression => Self::Compression,
        }
    }
}

/// The algorithms offered to a Host, most preferred first.
pub(super) fn preferred(allow_legacy: bool) -> Preferred {
    let mut preferred = Preferred::default();
    let legacy_host_key = Algorithm::Rsa { hash: None };
    // Russh includes ssh-rsa (RSA/SHA-1) by default. Reserve it for
    // explicitly opted-in Hosts, after RSA/SHA-2 and other modern keys.
    preferred.key.to_mut().retain(|key| *key != legacy_host_key);
    if allow_legacy {
        // SSH picks the first mutual algorithm in the client's list.
        preferred.key.to_mut().push(legacy_host_key);
        preferred.kex.to_mut().extend([
            kex::ECDH_SHA2_NISTP256,
            kex::ECDH_SHA2_NISTP384,
            kex::ECDH_SHA2_NISTP521,
            kex::DH_G14_SHA1,
            kex::DH_GEX_SHA1,
            kex::DH_G1_SHA1,
        ]);
        preferred.cipher.to_mut().extend([
            cipher::AES_256_CBC,
            cipher::AES_192_CBC,
            cipher::AES_128_CBC,
        ]);
    }
    preferred
}

fn names(preferred: &Preferred, kind: AlgorithmKind) -> Vec<String> {
    fn of<T: AsRef<str>>(list: &[T]) -> Vec<String> {
        list.iter().map(|name| name.as_ref().to_owned()).collect()
    }
    match kind {
        AlgorithmKind::Kex => of(&preferred.kex),
        AlgorithmKind::HostKey => preferred.key.iter().map(Algorithm::to_string).collect(),
        AlgorithmKind::Cipher => of(&preferred.cipher),
        AlgorithmKind::Mac => of(&preferred.mac),
        AlgorithmKind::Compression => of(&preferred.compression),
    }
}

/// Explains a handshake that found no common algorithm with `host`, or
/// `None` for any other error.
pub(super) fn no_common_algorithm(host: &Host, error: &russh::Error) -> Option<ConnectError> {
    let russh::Error::NoCommonAlgo { kind, theirs, .. } = error else {
        return None;
    };
    let kind = AlgorithmKind::from(kind);
    // Key exchange lists carry protocol markers, not algorithms.
    let offered: Vec<String> = theirs
        .iter()
        .filter(|name| !name.starts_with("ext-info-") && !name.starts_with("kex-strict-"))
        .cloned()
        .collect();
    let legacy_fix = !host.allow_legacy_algorithms
        && names(&preferred(true), kind)
            .iter()
            .any(|name| offered.contains(name));
    Some(ConnectError::NoCommonAlgorithm {
        host: host.id.clone(),
        kind,
        offered,
        legacy_fix,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hosts::{HostDraft, HostId};

    fn host(allow_legacy_algorithms: bool) -> Host {
        let draft: HostDraft = serde_json::from_value(serde_json::json!({
            "name": "h",
            "address": "a",
            "port": 22,
            "user": "u",
            "auth": { "type": "password" },
            "allowLegacyAlgorithms": allow_legacy_algorithms,
        }))
        .unwrap();
        draft.into_host(HostId::from("h".to_owned())).unwrap()
    }

    fn failure(kind: russh::AlgorithmKind, theirs: &[&str]) -> russh::Error {
        russh::Error::NoCommonAlgo {
            kind,
            ours: Vec::new(),
            theirs: theirs.iter().map(|s| (*s).to_owned()).collect(),
        }
    }

    fn explain(host: &Host, error: &russh::Error) -> (AlgorithmKind, Vec<String>, bool) {
        match no_common_algorithm(host, error) {
            Some(ConnectError::NoCommonAlgorithm {
                kind,
                offered,
                legacy_fix,
                ..
            }) => (kind, offered, legacy_fix),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn legacy_algorithms_are_offered_only_when_allowed_and_last() {
        let modern = names(&preferred(false), AlgorithmKind::HostKey);
        assert!(!modern.contains(&"ssh-rsa".to_owned()), "{modern:?}");
        let legacy = names(&preferred(true), AlgorithmKind::HostKey);
        assert_eq!(legacy.last().map(String::as_str), Some("ssh-rsa"));
        let kex = names(&preferred(true), AlgorithmKind::Kex);
        assert_eq!(
            kex.last().map(String::as_str),
            Some("diffie-hellman-group1-sha1")
        );
    }

    #[test]
    fn a_server_with_only_legacy_algorithms_gets_the_legacy_fix() {
        for (kind, theirs, expected) in [
            (
                russh::AlgorithmKind::Kex,
                &[
                    "diffie-hellman-group14-sha1",
                    "ext-info-s",
                    "kex-strict-s-v00@openssh.com",
                ][..],
                AlgorithmKind::Kex,
            ),
            (
                russh::AlgorithmKind::Key,
                &["ssh-rsa"][..],
                AlgorithmKind::HostKey,
            ),
            (
                russh::AlgorithmKind::Cipher,
                &["aes128-cbc"][..],
                AlgorithmKind::Cipher,
            ),
        ] {
            let (kind, offered, fix) = explain(&host(false), &failure(kind, theirs));
            assert_eq!(kind, expected);
            assert_eq!(offered, [theirs[0]]);
            assert!(fix, "{kind:?}");
        }
    }

    #[test]
    fn no_fix_when_legacy_algorithms_would_not_help_or_are_already_allowed() {
        let unknown = failure(russh::AlgorithmKind::Cipher, &["3des-cbc"]);
        assert!(!explain(&host(false), &unknown).2);
        let legacy = failure(russh::AlgorithmKind::Kex, &["diffie-hellman-group1-sha1"]);
        assert!(!explain(&host(true), &legacy).2);
        assert!(no_common_algorithm(&host(false), &russh::Error::Disconnect).is_none());
    }
}
