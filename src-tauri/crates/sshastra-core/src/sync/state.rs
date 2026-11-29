//! `sync-state.json` (ADR 0003, "Running sync"): what this computer last
//! merged with the Sync target (the base), its device id, the revision it
//! last read or wrote, and how the last round went. Local, written
//! atomically, never synced, and holds no secret.

use std::fs;
use std::io;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::document::{ItemKey, ItemKind};
use super::merge::Base;
use super::target::Revision;
use crate::fs_util::write_atomically_private;

/// The file's name in the app config directory.
pub const STATE_FILE: &str = "sync-state.json";

const STATE_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BaseEntry {
    kind: ItemKind,
    id: String,
    hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncState {
    version: u32,
    /// A random id for this computer, kept while it stays joined.
    pub device_id: String,
    /// The target revision the base came from.
    pub revision: Option<Revision>,
    /// When a round last finished, in milliseconds since the epoch.
    pub last_sync: Option<u64>,
    /// The kind of the last round's error (`wrongPassphrase`, `notFound` ...).
    pub last_error: Option<String>,
    base: Vec<BaseEntry>,
}

impl Default for SyncState {
    fn default() -> Self {
        Self {
            version: STATE_VERSION,
            device_id: uuid::Uuid::new_v4().to_string(),
            revision: None,
            last_sync: None,
            last_error: None,
            base: Vec::new(),
        }
    }
}

impl SyncState {
    /// The state at `path`; a fresh one (empty base) if there is none or it
    /// cannot be read, so that the next round merges from scratch.
    pub fn load(path: &Path) -> io::Result<Self> {
        match fs::read(path) {
            Ok(bytes) => Ok(serde_json::from_slice::<Self>(&bytes)
                .ok()
                .filter(|state| state.version == STATE_VERSION)
                .unwrap_or_default()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e),
        }
    }

    pub fn save(&self, path: &Path) -> io::Result<()> {
        let bytes = serde_json::to_vec_pretty(self).map_err(io::Error::other)?;
        write_atomically_private(path, &bytes)
    }

    /// Deletes the state at `path` (sync turned off); a missing file is fine.
    pub fn delete(path: &Path) -> io::Result<()> {
        match fs::remove_file(path) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }

    pub fn base(&self) -> Base {
        let mut base = Base::empty();
        for entry in &self.base {
            base.set(
                ItemKey {
                    kind: entry.kind,
                    id: entry.id.clone(),
                },
                entry.hash.clone(),
            );
        }
        base
    }

    pub fn set_base(&mut self, base: &Base) {
        let mut entries: Vec<BaseEntry> = base
            .entries()
            .map(|(key, hash)| BaseEntry {
                kind: key.kind,
                id: key.id.clone(),
                hash: hash.to_owned(),
            })
            .collect();
        entries.sort_by(|a, b| (a.kind, &a.id).cmp(&(b.kind, &b.id)));
        self.base = entries;
    }
}
