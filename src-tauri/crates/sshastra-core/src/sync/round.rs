//! A sync round (ADR 0003, "Running sync"): snapshot this computer's data,
//! read and decrypt the Sync target's file (and any conflicted copies), merge
//! against the base, apply the result here, write it back if it differs, and
//! move the base. A write that lost a race, or a store that changed while
//! the round ran, starts the round over.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use super::container::{self, ContainerError, Key};
use super::document::{DocumentError, ItemKey, Stamp, SyncDocument, Tombstone};
use super::merge::{merge, settle, Base, Conflict, Notice};
use super::state::SyncState;
use super::target::{Revision, SyncTarget, SyncTargetError};

/// A round gives up after this many tries (a lost write or a local change
/// each start it over).
const ATTEMPTS: usize = 4;

/// The user's answer to a conflict.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Choice {
    /// Keep this computer's version (or deletion) and write it.
    Local,
    /// Take the other side's version (or deletion) here.
    Remote,
}

/// Marks of the stores' state when a snapshot was taken (their change
/// counters); `apply` compares them to see whether a store changed since.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Generations {
    pub hosts: u64,
    pub snippets: u64,
    pub settings: u64,
}

/// This computer's synced data, as the round reads and writes it.
pub trait LocalData: Send + Sync {
    /// The data as a document stamped with `stamp`, and the stores' marks.
    fn snapshot(&self, stamp: &Stamp) -> Result<(SyncDocument, Generations), SyncError>;
    /// Makes the data equal to `document`, keeping local fields and local
    /// settings. Changes nothing and answers `false` if a store changed
    /// since the snapshot marked `since`.
    fn apply(&self, document: &SyncDocument, since: &Generations) -> Result<bool, SyncError>;
}

#[derive(Debug, thiserror::Error)]
pub enum SyncError {
    #[error(transparent)]
    Target(#[from] SyncTargetError),
    #[error("wrong passphrase or damaged sync file")]
    WrongPassphrase,
    #[error("the sync file was made by a newer SSH Astra")]
    NeedsUpdate,
    #[error("the sync file is not an SSH Astra sync file: {0}")]
    Damaged(String),
    #[error(
        "the passphrase needs at least {} characters",
        container::MIN_PASSPHRASE_CHARS
    )]
    PassphraseTooShort,
    #[error("could not save the synced data here: {0}")]
    Local(String),
    #[error("the data kept changing during the sync")]
    Busy,
}

impl SyncError {
    /// The error's kind as the UI words it.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Target(error) => error.kind(),
            Self::WrongPassphrase => "wrongPassphrase",
            Self::NeedsUpdate => "needsUpdate",
            Self::Damaged(_) => "damaged",
            Self::PassphraseTooShort => "passphraseTooShort",
            Self::Local(_) => "local",
            Self::Busy => "busy",
        }
    }
}

impl From<ContainerError> for SyncError {
    fn from(error: ContainerError) -> Self {
        match error {
            ContainerError::WrongPassphraseOrDamaged => Self::WrongPassphrase,
            ContainerError::NewerVersion => Self::NeedsUpdate,
            ContainerError::PassphraseTooShort => Self::PassphraseTooShort,
            ContainerError::Random(reason) => Self::Local(reason),
            other @ (ContainerError::NotABackup
            | ContainerError::Unsupported
            | ContainerError::TooLarge) => Self::Damaged(other.to_string()),
        }
    }
}

impl From<DocumentError> for SyncError {
    fn from(error: DocumentError) -> Self {
        match error {
            DocumentError::NewerVersion => Self::NeedsUpdate,
            DocumentError::Corrupt(reason) => Self::Damaged(reason),
            other => Self::Local(other.to_string()),
        }
    }
}

/// The Sync passphrase and the keys derived from it, one per salt, kept for
/// the session so that a round derives none once the file's key is known.
pub struct Keys {
    passphrase: Zeroizing<String>,
    keys: Vec<Key>,
}

impl Keys {
    pub fn new(passphrase: &str) -> Self {
        Self {
            passphrase: Zeroizing::new(passphrase.to_owned()),
            keys: Vec::new(),
        }
    }

    fn for_salt(&mut self, salt: [u8; 16]) -> &Key {
        let at = match self.keys.iter().position(|key| key.salt() == salt) {
            Some(at) => at,
            None => {
                self.keys.push(Key::derive(&self.passphrase, salt));
                self.keys.len() - 1
            }
        };
        &self.keys[at]
    }

    /// The document in a sync file.
    pub fn open(&mut self, file: &[u8]) -> Result<SyncDocument, SyncError> {
        let salt = container::salt_of(file)?;
        let payload = self.for_salt(salt).open(file)?;
        Ok(SyncDocument::from_json(&payload)?)
    }

    /// Seals `document` under the salt of the file it replaces, or under a
    /// new salt for a first write.
    fn seal(
        &mut self,
        salt: Option<[u8; 16]>,
        document: &SyncDocument,
    ) -> Result<Vec<u8>, SyncError> {
        let key = match salt.or_else(|| self.keys.first().map(Key::salt)) {
            Some(salt) => self.for_salt(salt),
            None => {
                self.keys.push(Key::create(&self.passphrase)?);
                &self.keys[0]
            }
        };
        Ok(key.seal(&document.to_json())?)
    }
}

/// What a round did.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RoundReport {
    /// Conflicts still open: each keeps this computer's value here.
    pub conflicts: Vec<Conflict>,
    /// Repairs that made the merged data loadable.
    pub notices: Vec<Notice>,
    /// Whether this computer's data changed.
    pub applied: bool,
    /// Whether the target's file was written.
    pub wrote: bool,
}

/// Runs one round, recording its outcome (time, error, base, revision) in
/// `state`. `choices` answer conflicts by key.
pub async fn run(
    target: &dyn SyncTarget,
    local: &dyn LocalData,
    state: &mut SyncState,
    keys: &mut Keys,
    choices: &HashMap<ItemKey, Choice>,
    stamp: &Stamp,
) -> Result<RoundReport, SyncError> {
    let mut result = Err(SyncError::Busy);
    for _ in 0..ATTEMPTS {
        match attempt(target, local, state, keys, choices, stamp).await {
            Ok(Some(report)) => {
                result = Ok(report);
                break;
            }
            Ok(None) => continue,
            Err(error) => {
                result = Err(error);
                break;
            }
        }
    }
    match &result {
        Ok(_) => {
            state.last_sync = Some(stamp.at);
            state.last_error = None;
        }
        Err(error) => state.last_error = Some(error.kind().to_owned()),
    }
    result
}

/// What the target held when read: its decrypted document (conflicted
/// copies merged in), revision and salt.
struct Remote {
    document: SyncDocument,
    main: SyncDocument,
    revision: Revision,
    salt: [u8; 16],
    copies: bool,
}

async fn read_remote(
    target: &dyn SyncTarget,
    keys: &mut Keys,
    base: &Base,
    stamp: &Stamp,
) -> Result<Option<Remote>, SyncError> {
    let Some(versioned) = target.read().await? else {
        return Ok(None);
    };
    let salt = container::salt_of(&versioned.bytes)?;
    let main = keys.open(&versioned.bytes)?.at_current_versions()?;
    let mut document = main.clone();
    for copy in &versioned.others {
        // A copy that cannot be read (another passphrase, damaged) is left
        // out; one from a newer app stops the round like the main file.
        let copy = match keys
            .open(copy)
            .and_then(|copy| Ok(copy.at_current_versions()?))
        {
            Ok(copy) => copy,
            Err(SyncError::NeedsUpdate) => return Err(SyncError::NeedsUpdate),
            Err(error) => {
                log::warn!("sync: left out a conflicted copy: {error}");
                continue;
            }
        };
        // Where a copy and the main file differ, the main file wins.
        document = merge(base, &copy, &document, stamp).document;
    }
    Ok(Some(Remote {
        document,
        main,
        revision: versioned.revision,
        salt,
        copies: !versioned.others.is_empty(),
    }))
}

/// One try: the report, or `None` to start over.
async fn attempt(
    target: &dyn SyncTarget,
    local: &dyn LocalData,
    state: &mut SyncState,
    keys: &mut Keys,
    choices: &HashMap<ItemKey, Choice>,
    stamp: &Stamp,
) -> Result<Option<RoundReport>, SyncError> {
    let (here, generations) = local.snapshot(stamp)?;
    // An empty target is a fresh start: nothing there means nothing deleted.
    let read = read_remote(target, keys, &state.base(), stamp).await?;
    let base = if read.is_some() {
        state.base()
    } else {
        Base::empty()
    };
    let remote = match &read {
        Some(remote) => remote.document.clone(),
        None => SyncDocument {
            items: Vec::new(),
            tombstones: Vec::new(),
            ..here.clone()
        },
    };
    let outcome = merge(&base, &here, &remote, stamp);

    let mut written = outcome.document.clone();
    let mut take_remote = HashSet::new();
    let mut open = Vec::new();
    let mut kept_here = false;
    for conflict in &outcome.conflicts {
        match choices.get(&conflict.key) {
            Some(Choice::Remote) => {
                take_remote.insert(conflict.key.clone());
            }
            Some(Choice::Local) => {
                kept_here = true;
                written.items.retain(|item| item.key() != conflict.key);
                written
                    .tombstones
                    .retain(|t| t.kind != conflict.key.kind || t.id != conflict.key.id);
                match &conflict.local {
                    Some(item) => written.items.push(item.clone()),
                    None => written.tombstones.push(Tombstone {
                        kind: conflict.key.kind,
                        id: conflict.key.id.clone(),
                        deleted_at: stamp.at,
                        deleted_by: stamp.by.clone(),
                    }),
                }
            }
            None => open.push(conflict.clone()),
        }
    }
    if kept_here {
        written.items = settle(written.items).0;
        written
            .tombstones
            .sort_by(|a, b| (a.kind, &a.id).cmp(&(b.kind, &b.id)));
    }
    // Open conflicts keep this computer's value here.
    let (applied, _) = outcome.resolved(&take_remote);

    let mut report = RoundReport {
        conflicts: open,
        notices: outcome.notices.clone(),
        ..RoundReport::default()
    };
    // Publish to the remote target BEFORE mutating local stores so a lost
    // write race or network error never leaves local disk ahead of `state.base()`.
    let mut revision = read.as_ref().map(|remote| remote.revision.clone());
    let unchanged = read.as_ref().is_some_and(|remote| {
        !remote.copies && written.same_items(&remote.main) && written.same_tombstones(&remote.main)
    });
    if !unchanged {
        let bytes = keys.seal(read.as_ref().map(|remote| remote.salt), &written)?;
        match target.write(&bytes, revision.as_ref()).await {
            Ok(next) => revision = Some(next),
            Err(SyncTargetError::Conflict) => return Ok(None),
            Err(error) => return Err(error.into()),
        }
        report.wrote = true;
    }

    if !applied.same_items(&here) {
        let apply_result = local.apply(&applied, &generations);
        if !matches!(apply_result, Ok(true)) {
            // If we already published `written` to the target but could not
            // apply remote updates locally (concurrent local edit or disk error),
            // advance `state.base()` ONLY for items where `here` already matched
            // what we just published. That prevents our own published snapshot
            // from colliding with the user's concurrent local edit on retry,
            // while keeping unapplied remote items clean against the old base.
            if report.wrote {
                let mut partial = base.clone();
                let published = Base::of(&written);
                let local_base = Base::of(&here);
                for (key, hash) in local_base.entries() {
                    if published.get(key) == Some(hash) {
                        partial.set(key.clone(), hash.to_owned());
                    }
                }
                for (key, _) in base.entries() {
                    if local_base.get(key).is_none() && published.get(key).is_none() {
                        partial.remove(key);
                    }
                }
                state.set_base(&partial);
                state.revision = revision;
            }
            return match apply_result {
                Ok(false) => Ok(None),
                Err(error) => Err(error),
                Ok(true) => unreachable!(),
            };
        }
        report.applied = true;
    }

    // The base follows what was written, except where a conflict is still
    // open: there it stays, so that the item stays in conflict.
    let mut next = Base::of(&written);
    for conflict in &report.conflicts {
        match base.get(&conflict.key) {
            Some(hash) => next.set(conflict.key.clone(), hash.to_owned()),
            None => next.remove(&conflict.key),
        }
    }
    state.set_base(&next);
    state.revision = revision;
    Ok(Some(report))
}
