//! Restoring a Backup (ADR 0003, "Restoring a Backup"): a preview of what
//! changes, then the data to apply. Merge adds what is new and asks about
//! what differs, never deleting; Replace makes the synced data equal to the
//! Backup. Both ignore the file's tombstones and leave local fields and local
//! settings sections alone.

use std::collections::{BTreeSet, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::document::{Item, ItemKey, ItemKind, Stamp, SyncDocument};
use super::merge::{merge, settle, Base, ConflictReason, Notice};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RestoreMode {
    Merge,
    Replace,
}

/// What happens to a Backup Host that is new here but whose name a Host here
/// already has.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NameClash {
    /// Leave it out; references to it use the Host here.
    Skip,
    /// Add it under a free name (`web (2)`).
    Rename,
}

/// The user's answers to a preview.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreChoices {
    pub clash: NameClash,
    /// Conflicts that take the Backup's version; the others keep this computer's.
    #[serde(default)]
    pub take_backup: HashSet<ItemKey>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreEntry {
    pub kind: ItemKind,
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreConflict {
    pub kind: ItemKind,
    pub id: String,
    pub name: String,
    pub reason: ConflictReason,
}

/// What a restore would do, before anything changes.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestorePreview {
    /// Groups, Hosts, Snippets and Triggers new here.
    pub added: Vec<RestoreEntry>,
    /// Replace: records here that take the Backup's version.
    pub changed: Vec<RestoreEntry>,
    /// Replace: records here that the Backup does not have.
    pub removed: Vec<RestoreEntry>,
    /// Merge: records that differ, to choose for.
    pub conflicts: Vec<RestoreConflict>,
    /// Merge: names of new Backup Hosts that a Host here already has.
    pub clashes: Vec<String>,
    /// Ids of the portable settings (`terminal.fontSize`) that change.
    pub settings: Vec<String>,
    /// Repairs that make the result loadable.
    pub notices: Vec<Notice>,
}

/// What restoring `backup` over `local` (this computer's document) in `mode`
/// would do.
pub fn preview(local: &SyncDocument, backup: &SyncDocument, mode: RestoreMode) -> RestorePreview {
    let backup = without_tombstones(backup);
    let local_items = by_key(local);
    let backup_items = by_key(&backup);
    let records = |items: &HashMap<ItemKey, &Item>, keep: &dyn Fn(&ItemKey, &Item) -> bool| {
        let mut entries: Vec<RestoreEntry> = items
            .iter()
            .filter(|(key, item)| key.kind.is_record() && keep(key, item))
            .map(|(key, item)| entry(key, item))
            .collect();
        entries.sort_by(|a, b| (a.kind, &a.name, &a.id).cmp(&(b.kind, &b.name, &b.id)));
        entries
    };
    let added = records(&backup_items, &|key, _| !local_items.contains_key(key));
    let settings = changed_settings(&local_items, &backup_items, mode);
    match mode {
        RestoreMode::Merge => {
            let outcome = merge(&Base::empty(), local, &backup, &stamp_of(local));
            let mut conflicts: Vec<RestoreConflict> = outcome
                .conflicts
                .iter()
                .map(|conflict| {
                    let item = conflict.local.as_ref().or(conflict.remote.as_ref());
                    RestoreConflict {
                        kind: conflict.key.kind,
                        id: conflict.key.id.clone(),
                        name: item.map_or_else(|| conflict.key.id.clone(), Item::display_name),
                        reason: conflict.reason,
                    }
                })
                .collect();
            conflicts.sort_by(|a, b| (a.kind, &a.name, &a.id).cmp(&(b.kind, &b.name, &b.id)));
            RestorePreview {
                clashes: clashes(local, &backup).into_iter().collect(),
                added,
                conflicts,
                settings,
                notices: outcome.notices,
                ..RestorePreview::default()
            }
        }
        RestoreMode::Replace => {
            let changed = records(&backup_items, &|key, item| {
                local_items
                    .get(key)
                    .is_some_and(|here| here.value != item.value)
            });
            let removed = records(&local_items, &|key, _| !backup_items.contains_key(key));
            let (_, notices) = settle(backup.items.clone());
            RestorePreview {
                added,
                changed,
                removed,
                settings,
                notices,
                ..RestorePreview::default()
            }
        }
    }
}

/// The document to apply: restoring `backup` over `local` in `mode`, with the
/// user's `choices` from the preview.
pub fn restore(
    local: &SyncDocument,
    backup: &SyncDocument,
    mode: RestoreMode,
    choices: &RestoreChoices,
) -> SyncDocument {
    let mut backup = without_tombstones(backup);
    match mode {
        RestoreMode::Merge => {
            resolve_clashes(local, &mut backup, choices.clash);
            let outcome = merge(&Base::empty(), local, &backup, &stamp_of(local));
            outcome.resolved(&choices.take_backup).0
        }
        RestoreMode::Replace => {
            let (items, _) = settle(backup.items.clone());
            SyncDocument { items, ..backup }
        }
    }
}

fn stamp_of(document: &SyncDocument) -> Stamp {
    Stamp {
        at: document.written_at,
        by: document.written_by.clone(),
    }
}

fn without_tombstones(document: &SyncDocument) -> SyncDocument {
    SyncDocument {
        tombstones: Vec::new(),
        ..document.clone()
    }
}

fn by_key(document: &SyncDocument) -> HashMap<ItemKey, &Item> {
    document
        .items
        .iter()
        .map(|item| (item.key(), item))
        .collect()
}

fn entry(key: &ItemKey, item: &Item) -> RestoreEntry {
    RestoreEntry {
        kind: key.kind,
        id: key.id.clone(),
        name: item.display_name(),
    }
}

fn changed_settings(
    local: &HashMap<ItemKey, &Item>,
    backup: &HashMap<ItemKey, &Item>,
    mode: RestoreMode,
) -> Vec<String> {
    let ids: BTreeSet<&String> = local
        .keys()
        .chain(backup.keys())
        .filter(|key| key.kind == ItemKind::Setting)
        .map(|key| &key.id)
        .collect();
    ids.into_iter()
        .filter(|id| {
            let key = ItemKey {
                kind: ItemKind::Setting,
                id: (*id).clone(),
            };
            match (local.get(&key), backup.get(&key)) {
                (Some(here), Some(there)) => here.value != there.value,
                (None, Some(_)) => true,
                (Some(_), None) => mode == RestoreMode::Replace,
                (None, None) => false,
            }
        })
        .cloned()
        .collect()
}

fn host_name(item: &Item) -> Option<&str> {
    item.value.get("name").and_then(Value::as_str)
}

/// Names of Backup Hosts new here whose name a Host here already has.
fn clashes(local: &SyncDocument, backup: &SyncDocument) -> BTreeSet<String> {
    let local_ids: HashSet<&str> = hosts(local).map(|item| item.id.as_str()).collect();
    let local_names: HashSet<&str> = hosts(local).filter_map(host_name).collect();
    hosts(backup)
        .filter(|item| !local_ids.contains(item.id.as_str()))
        .filter_map(host_name)
        .filter(|name| local_names.contains(name))
        .map(str::to_owned)
        .collect()
}

fn hosts(document: &SyncDocument) -> impl Iterator<Item = &Item> {
    document
        .items
        .iter()
        .filter(|item| item.kind == ItemKind::Host)
}

fn resolve_clashes(local: &SyncDocument, backup: &mut SyncDocument, clash: NameClash) {
    let names = clashes(local, backup);
    if names.is_empty() {
        return;
    }
    let local_by_name: HashMap<&str, &str> = hosts(local)
        .filter_map(|item| Some((host_name(item)?, item.id.as_str())))
        .collect();
    let local_ids: HashSet<&str> = hosts(local).map(|item| item.id.as_str()).collect();
    let clashing = |item: &Item| {
        item.kind == ItemKind::Host
            && !local_ids.contains(item.id.as_str())
            && host_name(item).is_some_and(|name| names.contains(name))
    };
    match clash {
        NameClash::Skip => {
            // The skipped Host's id → the Host here with its name.
            let replaced: HashMap<String, String> = backup
                .items
                .iter()
                .filter(|item| clashing(item))
                .filter_map(|item| {
                    let here = local_by_name.get(host_name(item)?)?;
                    Some((item.id.clone(), (*here).to_owned()))
                })
                .collect();
            backup.items.retain(|item| !clashing(item));
            for item in &mut backup.items {
                let jump = item.value.get("jumpHost").and_then(Value::as_str);
                if let Some(here) = jump
                    .filter(|_| item.kind == ItemKind::Host)
                    .and_then(|j| replaced.get(j))
                {
                    item.value["jumpHost"] = Value::from(here.clone());
                }
                if item.kind != ItemKind::Snippet {
                    continue;
                }
                if let Some(list) = item.value.get_mut("hostIds").and_then(Value::as_array_mut) {
                    for id in list.iter_mut() {
                        if let Some(here) = id.as_str().and_then(|id| replaced.get(id)) {
                            *id = Value::from(here.clone());
                        }
                    }
                }
            }
        }
        NameClash::Rename => {
            let mut taken: HashSet<String> = hosts(local)
                .chain(hosts(backup))
                .filter_map(host_name)
                .map(str::to_owned)
                .collect();
            for item in backup.items.iter_mut().filter(|item| clashing(item)) {
                let name = host_name(item).unwrap_or_default().to_owned();
                let free = (2..)
                    .map(|n| format!("{name} ({n})"))
                    .find(|candidate| !taken.contains(candidate))
                    .expect("some numbered name is free");
                taken.insert(free.clone());
                item.value["name"] = Value::from(free);
            }
        }
    }
}
