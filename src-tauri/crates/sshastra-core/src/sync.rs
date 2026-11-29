//! Backups and sync to the user's own storage (ADR 0003): the encrypted
//! container, the sync document, the item-by-item merge, which settings are
//! portable, restoring a Backup, Sync targets and sync rounds.

pub mod backup;
pub mod container;
pub mod document;
pub mod merge;
pub mod portability;
pub mod restore;
pub mod round;
pub mod state;
pub mod target;

pub use document::{
    DocumentError, Item, ItemKey, ItemKind, Snapshot, Stamp, Store, SyncDocument, SyncedData,
    Tombstone,
};
pub use merge::{merge, Base, Conflict, ConflictReason, MergeOutcome, Notice, RepairProblem};
pub use portability::Portability;
pub use restore::{NameClash, RestoreChoices, RestoreMode, RestorePreview};
pub use round::SyncError;
