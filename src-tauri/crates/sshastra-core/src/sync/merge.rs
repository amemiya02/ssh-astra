//! The item-by-item merge of two sync documents against the state this
//! computer last merged (ADR 0003, "Merge"). Pure: no clocks are compared,
//! and every device computes the same result from the same inputs.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::document::{
    group_order, host_order, order_kind, Item, ItemKey, ItemKind, Stamp, SyncDocument, Tombstone,
    SNIPPET_ORDER, TRIGGER_ORDER,
};

/// How long a tombstone is kept after its deletion.
pub const TOMBSTONE_LIFETIME_MS: u64 = 90 * 24 * 60 * 60 * 1000;

/// What this computer last merged: each item's hash by `kind:id`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Base(HashMap<ItemKey, String>);

impl Base {
    /// No previous merge: a first sync, or restoring a Backup.
    pub fn empty() -> Self {
        Self::default()
    }

    /// The base after merging `document`.
    pub fn of(document: &SyncDocument) -> Self {
        Self(
            document
                .items
                .iter()
                .map(|item| (item.key(), item_hash(&item.value)))
                .collect(),
        )
    }

    pub fn get(&self, key: &ItemKey) -> Option<&str> {
        self.0.get(key).map(String::as_str)
    }

    pub fn set(&mut self, key: ItemKey, hash: String) {
        self.0.insert(key, hash);
    }

    pub fn remove(&mut self, key: &ItemKey) {
        self.0.remove(key);
    }

    pub fn entries(&self) -> impl Iterator<Item = (&ItemKey, &str)> {
        self.0.iter().map(|(key, hash)| (key, hash.as_str()))
    }
}

/// The SHA-256 (hex) of `value`'s canonical JSON: object keys sorted, no
/// whitespace.
pub fn item_hash(value: &Value) -> String {
    let mut canonical = String::new();
    write_canonical(value, &mut canonical);
    Sha256::digest(canonical.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn write_canonical(value: &Value, out: &mut String) {
    match value {
        Value::Object(fields) => {
            let sorted: BTreeMap<&String, &Value> = fields.iter().collect();
            out.push('{');
            for (at, (key, value)) in sorted.into_iter().enumerate() {
                if at > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String(key.clone()).to_string());
                out.push(':');
                write_canonical(value, out);
            }
            out.push('}');
        }
        Value::Array(values) => {
            out.push('[');
            for (at, value) in values.iter().enumerate() {
                if at > 0 {
                    out.push(',');
                }
                write_canonical(value, out);
            }
            out.push(']');
        }
        other => out.push_str(&other.to_string()),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ConflictReason {
    /// Both sides changed the item differently.
    BothChanged,
    /// Deleted on this computer, changed on the other side.
    DeletedHere,
    /// Changed on this computer, deleted on the other side.
    DeletedThere,
}

/// A Group, Host, Snippet or Trigger the user has to choose for.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    pub key: ItemKey,
    pub reason: ConflictReason,
    /// This computer's version; `None` when deleted here.
    pub local: Option<Item>,
    /// The other side's version; `None` when deleted there.
    pub remote: Option<Item>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RepairProblem {
    /// Its Group (or parent Group) no longer exists: moved to the top level.
    MovedToTop,
    /// Its Jump host no longer exists: it connects directly.
    JumpHostCleared,
    /// A Host it was limited to no longer exists.
    SnippetHostRemoved,
    /// Its Group or Jump host reference closed a loop and was removed.
    LoopBroken,
}

/// A repair that made the merged data loadable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Notice {
    pub key: ItemKey,
    pub name: String,
    pub problem: RepairProblem,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MergeOutcome {
    /// The merged document to write: an open conflict keeps the other side's
    /// value.
    pub document: SyncDocument,
    pub conflicts: Vec<Conflict>,
    pub notices: Vec<Notice>,
}

impl MergeOutcome {
    /// The data this computer applies: each conflict takes the other side's
    /// value if its key is in `take_remote`, else this computer's.
    pub fn resolved(&self, take_remote: &HashSet<ItemKey>) -> (SyncDocument, Vec<Notice>) {
        let mut items = self.document.items.clone();
        for conflict in &self.conflicts {
            if take_remote.contains(&conflict.key) {
                continue;
            }
            items.retain(|item| item.key() != conflict.key);
            items.extend(conflict.local.clone());
        }
        let (items, notices) = settle(items);
        let mut document = self.document.clone();
        document.items = items;
        (document, notices)
    }
}

/// Merges `local` (this computer's data) and `remote` (the other side's)
/// against `base`, stamping new tombstones with `stamp`.
pub fn merge(
    base: &Base,
    local: &SyncDocument,
    remote: &SyncDocument,
    stamp: &Stamp,
) -> MergeOutcome {
    let local_items: HashMap<ItemKey, &Item> = local.items.iter().map(|i| (i.key(), i)).collect();
    let remote_items: HashMap<ItemKey, &Item> = remote.items.iter().map(|i| (i.key(), i)).collect();
    let mut tombstones: HashMap<ItemKey, Tombstone> = HashMap::new();
    for tombstone in local.tombstones.iter().chain(&remote.tombstones) {
        let key = ItemKey {
            kind: tombstone.kind,
            id: tombstone.id.clone(),
        };
        let newer = tombstones
            .get(&key)
            .is_none_or(|kept| kept.deleted_at < tombstone.deleted_at);
        if newer {
            tombstones.insert(key, tombstone.clone());
        }
    }
    let keys: BTreeSet<ItemKey> = base
        .0
        .keys()
        .chain(local_items.keys())
        .chain(remote_items.keys())
        .cloned()
        .collect();

    let mut items = Vec::new();
    let mut conflicts = Vec::new();
    for key in keys {
        let local = local_items.get(&key).copied();
        let remote = remote_items.get(&key).copied();
        let base_hash = base.get(&key);
        let changed = |item: &Item| base_hash != Some(item_hash(&item.value).as_str());
        let record = key.kind.is_record();
        let mut conflict = |reason| {
            conflicts.push(Conflict {
                key: key.clone(),
                reason,
                local: local.cloned(),
                remote: remote.cloned(),
            })
        };
        let chosen: Option<&Item> = match (base_hash, local, remote) {
            (_, None, None) => None,
            (None, Some(l), None) => {
                if tombstones.contains_key(&key) && record {
                    conflict(ConflictReason::DeletedThere);
                    None
                } else if tombstones.contains_key(&key) {
                    None
                } else {
                    Some(l)
                }
            }
            (None, None, Some(r)) => Some(r),
            (None, Some(l), Some(r)) => {
                if l.value != r.value && record {
                    conflict(ConflictReason::BothChanged);
                }
                Some(if l.value == r.value { l } else { r })
            }
            (Some(_), Some(l), Some(r)) => match (changed(l), changed(r)) {
                (false, _) => Some(r),
                (true, false) => Some(l),
                (true, true) if l.value == r.value => Some(l),
                (true, true) => {
                    if record {
                        conflict(ConflictReason::BothChanged);
                    }
                    Some(r)
                }
            },
            (Some(_), None, Some(r)) => {
                if !changed(r) {
                    tombstones.insert(
                        key.clone(),
                        Tombstone {
                            kind: key.kind,
                            id: key.id.clone(),
                            deleted_at: stamp.at,
                            deleted_by: stamp.by.clone(),
                        },
                    );
                    None
                } else {
                    if record {
                        conflict(ConflictReason::DeletedHere);
                    }
                    Some(r)
                }
            }
            (Some(_), Some(l), None) => {
                if changed(l) && record {
                    conflict(ConflictReason::DeletedThere);
                }
                None
            }
        };
        items.extend(chosen.cloned());
    }

    let (items, notices) = settle(items);
    let present: HashSet<ItemKey> = items.iter().map(Item::key).collect();
    let mut tombstones: Vec<Tombstone> = tombstones
        .into_iter()
        .filter(|(key, tombstone)| {
            !present.contains(key)
                && tombstone.deleted_at.saturating_add(TOMBSTONE_LIFETIME_MS) >= stamp.at
        })
        .map(|(_, tombstone)| tombstone)
        .collect();
    tombstones.sort_by(|a, b| (a.kind, &a.id).cmp(&(b.kind, &b.id)));
    MergeOutcome {
        document: SyncDocument {
            written_at: stamp.at,
            written_by: stamp.by.clone(),
            items,
            tombstones,
            ..local.clone()
        },
        conflicts,
        notices,
    }
}

/// Makes merged items loadable, deterministically: dangling Group, parent,
/// Jump host and Snippet Host references are cleared, loops are broken at the
/// member with the lowest id, and every `order` list holds exactly the
/// existing siblings (listed ones first, in their order). Items come back
/// sorted by kind and id.
pub(crate) fn settle(mut items: Vec<Item>) -> (Vec<Item>, Vec<Notice>) {
    items.sort_by(|a, b| (a.kind, &a.id).cmp(&(b.kind, &b.id)));
    let mut notices = Vec::new();
    let ids = |items: &[Item], kind: ItemKind| -> HashSet<String> {
        items
            .iter()
            .filter(|i| i.kind == kind)
            .map(|i| i.id.clone())
            .collect()
    };

    let groups = ids(&items, ItemKind::Group);
    clear_dangling(
        &mut items,
        ItemKind::Group,
        "parentId",
        &groups,
        RepairProblem::MovedToTop,
        &mut notices,
    );
    break_loops(&mut items, ItemKind::Group, "parentId", &mut notices);
    clear_dangling(
        &mut items,
        ItemKind::Host,
        "groupId",
        &groups,
        RepairProblem::MovedToTop,
        &mut notices,
    );
    let hosts = ids(&items, ItemKind::Host);
    clear_dangling(
        &mut items,
        ItemKind::Host,
        "jumpHost",
        &hosts,
        RepairProblem::JumpHostCleared,
        &mut notices,
    );
    break_loops(&mut items, ItemKind::Host, "jumpHost", &mut notices);
    for item in items.iter_mut().filter(|i| i.kind == ItemKind::Snippet) {
        let Some(list) = item.value.get_mut("hostIds").and_then(Value::as_array_mut) else {
            continue;
        };
        let before = list.len();
        list.retain(|id| id.as_str().is_some_and(|id| hosts.contains(id)));
        if list.len() != before {
            notices.push(notice(item, RepairProblem::SnippetHostRemoved));
        }
    }

    // Each record's sibling list, in item order.
    let mut members: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for item in &items {
        let reference = |field: &str| {
            item.value
                .get(field)
                .and_then(Value::as_str)
                .map(str::to_owned)
        };
        let list = match item.kind {
            ItemKind::Group => group_order(reference("parentId")),
            ItemKind::Host => host_order(reference("groupId")),
            ItemKind::Snippet => SNIPPET_ORDER.into(),
            ItemKind::Trigger => TRIGGER_ORDER.into(),
            ItemKind::Order | ItemKind::Setting => continue,
        };
        members.entry(list).or_default().push(item.id.clone());
    }
    let mut orders: Vec<Item> = Vec::new();
    for item in items.iter().filter(|i| i.kind == ItemKind::Order) {
        let Some(siblings) = members.remove(&item.id) else {
            continue;
        };
        let present: HashSet<&str> = siblings.iter().map(String::as_str).collect();
        let mut listed: Vec<String> = Vec::new();
        for id in item
            .value
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if present.contains(id) && !listed.iter().any(|l| l == id) {
                listed.push(id.to_owned());
            }
        }
        for id in siblings {
            if !listed.contains(&id) {
                listed.push(id);
            }
        }
        let mut order = item.clone();
        order.value = listed.into_iter().map(Value::from).collect();
        orders.push(order);
    }
    let stamp = items
        .iter()
        .max_by_key(|item| item.modified_at)
        .map(|item| (item.modified_at, item.modified_by.clone()))
        .unwrap_or_default();
    for (list, siblings) in members {
        if order_kind(&list).is_some() {
            orders.push(Item {
                kind: ItemKind::Order,
                id: list,
                modified_at: stamp.0,
                modified_by: stamp.1.clone(),
                value: siblings.into_iter().map(Value::from).collect(),
            });
        }
    }
    items.retain(|item| item.kind != ItemKind::Order);
    items.extend(orders);
    items.sort_by(|a, b| (a.kind, &a.id).cmp(&(b.kind, &b.id)));
    (items, notices)
}

fn notice(item: &Item, problem: RepairProblem) -> Notice {
    Notice {
        key: item.key(),
        name: item.display_name(),
        problem,
    }
}

fn clear_dangling(
    items: &mut [Item],
    kind: ItemKind,
    field: &str,
    existing: &HashSet<String>,
    problem: RepairProblem,
    notices: &mut Vec<Notice>,
) {
    for item in items.iter_mut().filter(|i| i.kind == kind) {
        let dangling = item
            .value
            .get(field)
            .and_then(Value::as_str)
            .is_some_and(|id| !existing.contains(id));
        if dangling {
            item.value[field] = Value::Null;
            notices.push(notice(item, problem));
        }
    }
}

/// Breaks every loop of `field` references among `kind` items by clearing
/// the reference of the loop's member with the lowest id.
fn break_loops(items: &mut [Item], kind: ItemKind, field: &str, notices: &mut Vec<Notice>) {
    loop {
        let next: BTreeMap<String, String> = items
            .iter()
            .filter(|i| i.kind == kind)
            .filter_map(|i| Some((i.id.clone(), i.value.get(field)?.as_str()?.to_owned())))
            .collect();
        let Some(lowest) = next.keys().find_map(|start| {
            let mut path: Vec<&String> = vec![start];
            let mut current = start;
            while let Some(following) = next.get(current) {
                if let Some(at) = path.iter().position(|seen| *seen == following) {
                    return path[at..].iter().min().map(|id| (*id).clone());
                }
                path.push(following);
                current = following;
            }
            None
        }) else {
            return;
        };
        if let Some(item) = items.iter_mut().find(|i| i.kind == kind && i.id == lowest) {
            item.value[field] = Value::Null;
            notices.push(notice(item, RepairProblem::LoopBroken));
        }
    }
}
