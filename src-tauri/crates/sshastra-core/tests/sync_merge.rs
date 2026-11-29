//! `sync::merge` (ADR 0003, "Merge"): each row of the merge table, settings
//! and order items, tombstones and the repair pass.

use std::collections::HashSet;

use serde_json::{json, Value};
use sshastra_core::sync::{
    merge, Base, ConflictReason, Item, ItemKey, ItemKind, RepairProblem, Stamp, SyncDocument,
    Tombstone,
};

const NOW: u64 = 200 * 24 * 60 * 60 * 1000;

fn stamp() -> Stamp {
    Stamp {
        at: NOW,
        by: "Laptop".into(),
    }
}

fn item(kind: ItemKind, id: &str, value: Value) -> Item {
    Item {
        kind,
        id: id.into(),
        modified_at: 1,
        modified_by: "Studio".into(),
        value,
    }
}

fn snippet(id: &str, command: &str) -> Item {
    item(
        ItemKind::Snippet,
        id,
        json!({ "id": id, "name": id, "command": command, "group": null, "hostIds": [], "sendEnter": true }),
    )
}

fn host(id: &str, port: u16) -> Item {
    item(
        ItemKind::Host,
        id,
        json!({ "id": id, "name": id, "address": "h", "port": port, "groupId": null, "jumpHost": null }),
    )
}

fn document(items: Vec<Item>) -> SyncDocument {
    SyncDocument {
        format: "sshastra-backup".into(),
        version: 1,
        hosts_version: 25,
        snippets_version: 2,
        written_at: 1,
        written_by: "Studio".into(),
        items,
        tombstones: Vec::new(),
    }
}

fn key(kind: ItemKind, id: &str) -> ItemKey {
    ItemKey {
        kind,
        id: id.into(),
    }
}

fn value_of(document: &SyncDocument, kind: ItemKind, id: &str) -> Option<Value> {
    document.item(&key(kind, id)).map(|item| item.value.clone())
}

fn tombstone(id: &str, deleted_at: u64) -> Tombstone {
    Tombstone {
        kind: ItemKind::Snippet,
        id: id.into(),
        deleted_at,
        deleted_by: "Studio".into(),
    }
}

#[test]
fn without_a_base_new_items_on_either_side_are_kept() {
    let local = document(vec![snippet("a", "ls")]);
    let remote = document(vec![snippet("b", "pwd")]);
    let outcome = merge(&Base::empty(), &local, &remote, &stamp());
    assert!(outcome.conflicts.is_empty());
    assert!(value_of(&outcome.document, ItemKind::Snippet, "a").is_some());
    assert!(value_of(&outcome.document, ItemKind::Snippet, "b").is_some());
}

#[test]
fn without_a_base_a_difference_is_a_conflict_and_equal_values_are_kept() {
    let local = document(vec![snippet("a", "ls"), snippet("same", "x")]);
    let remote = document(vec![snippet("a", "ls -l"), snippet("same", "x")]);
    let outcome = merge(&Base::empty(), &local, &remote, &stamp());
    assert_eq!(outcome.conflicts.len(), 1);
    let conflict = &outcome.conflicts[0];
    assert_eq!(conflict.key, key(ItemKind::Snippet, "a"));
    assert_eq!(conflict.reason, ConflictReason::BothChanged);
    // The written document keeps the other side's value while it is open.
    assert_eq!(
        value_of(&outcome.document, ItemKind::Snippet, "a").unwrap()["command"],
        "ls -l"
    );
    // This computer keeps its own unless it takes the other's.
    let (mine, _) = outcome.resolved(&HashSet::new());
    assert_eq!(
        value_of(&mine, ItemKind::Snippet, "a").unwrap()["command"],
        "ls"
    );
    let (theirs, _) = outcome.resolved(&[key(ItemKind::Snippet, "a")].into());
    assert_eq!(
        value_of(&theirs, ItemKind::Snippet, "a").unwrap()["command"],
        "ls -l"
    );
}

#[test]
fn without_a_base_an_item_deleted_elsewhere_is_a_conflict() {
    let local = document(vec![snippet("a", "ls")]);
    let mut remote = document(vec![]);
    remote.tombstones.push(tombstone("a", NOW - 1000));
    let outcome = merge(&Base::empty(), &local, &remote, &stamp());
    assert_eq!(outcome.conflicts[0].reason, ConflictReason::DeletedThere);
    assert!(value_of(&outcome.document, ItemKind::Snippet, "a").is_none());
    let (mine, _) = outcome.resolved(&HashSet::new());
    assert!(value_of(&mine, ItemKind::Snippet, "a").is_some());
}

#[test]
fn a_change_on_one_side_wins_over_the_unchanged_side() {
    let base_doc = document(vec![snippet("a", "ls"), snippet("b", "pwd")]);
    let base = Base::of(&base_doc);
    let local = document(vec![snippet("a", "ls -la"), snippet("b", "pwd")]);
    let remote = document(vec![snippet("a", "ls"), snippet("b", "pwd -P")]);
    let outcome = merge(&base, &local, &remote, &stamp());
    assert!(outcome.conflicts.is_empty());
    assert_eq!(
        value_of(&outcome.document, ItemKind::Snippet, "a").unwrap()["command"],
        "ls -la"
    );
    assert_eq!(
        value_of(&outcome.document, ItemKind::Snippet, "b").unwrap()["command"],
        "pwd -P"
    );
}

#[test]
fn the_same_change_on_both_sides_is_no_conflict_and_different_ones_are() {
    let base = Base::of(&document(vec![snippet("a", "ls"), snippet("b", "pwd")]));
    let local = document(vec![snippet("a", "ls -l"), snippet("b", "pwd -L")]);
    let remote = document(vec![snippet("a", "ls -l"), snippet("b", "pwd -P")]);
    let outcome = merge(&base, &local, &remote, &stamp());
    let keys: Vec<&ItemKey> = outcome.conflicts.iter().map(|c| &c.key).collect();
    assert_eq!(keys, [&key(ItemKind::Snippet, "b")]);
}

#[test]
fn a_deletion_here_of_an_unchanged_item_writes_a_tombstone() {
    let base = Base::of(&document(vec![snippet("a", "ls")]));
    let local = document(vec![]);
    let remote = document(vec![snippet("a", "ls")]);
    let outcome = merge(&base, &local, &remote, &stamp());
    assert!(outcome.conflicts.is_empty());
    assert!(value_of(&outcome.document, ItemKind::Snippet, "a").is_none());
    assert_eq!(outcome.document.tombstones[0].id, "a");
    assert_eq!(outcome.document.tombstones[0].deleted_by, "Laptop");
}

#[test]
fn a_deletion_elsewhere_of_an_item_unchanged_here_deletes_it_here() {
    let base = Base::of(&document(vec![snippet("a", "ls")]));
    let local = document(vec![snippet("a", "ls")]);
    let remote = document(vec![]);
    let outcome = merge(&base, &local, &remote, &stamp());
    assert!(outcome.conflicts.is_empty());
    let (mine, _) = outcome.resolved(&HashSet::new());
    assert!(value_of(&mine, ItemKind::Snippet, "a").is_none());
}

#[test]
fn a_deletion_against_an_edit_is_a_conflict_either_way() {
    let base = Base::of(&document(vec![snippet("a", "ls"), snippet("b", "pwd")]));
    let local = document(vec![snippet("b", "pwd -P")]);
    let remote = document(vec![snippet("a", "ls -l")]);
    let outcome = merge(&base, &local, &remote, &stamp());
    let reasons: Vec<(String, ConflictReason)> = outcome
        .conflicts
        .iter()
        .map(|c| (c.key.id.clone(), c.reason))
        .collect();
    assert_eq!(
        reasons,
        [
            ("a".into(), ConflictReason::DeletedHere),
            ("b".into(), ConflictReason::DeletedThere)
        ]
    );
}

#[test]
fn settings_and_order_take_the_other_sides_value_when_both_changed() {
    let base = Base::of(&document(vec![
        item(ItemKind::Setting, "terminal.fontSize", json!(13)),
        item(ItemKind::Setting, "terminal.cursorStyle", json!("block")),
    ]));
    let local = document(vec![
        item(ItemKind::Setting, "terminal.fontSize", json!(14)),
        item(ItemKind::Setting, "terminal.cursorStyle", json!("bar")),
    ]);
    let remote = document(vec![
        item(ItemKind::Setting, "terminal.fontSize", json!(15)),
        item(ItemKind::Setting, "terminal.cursorStyle", json!("block")),
    ]);
    let outcome = merge(&base, &local, &remote, &stamp());
    assert!(outcome.conflicts.is_empty());
    assert_eq!(
        value_of(&outcome.document, ItemKind::Setting, "terminal.fontSize"),
        Some(json!(15))
    );
    // Only one side changed the cursor: field by field, so both changes survive.
    assert_eq!(
        value_of(&outcome.document, ItemKind::Setting, "terminal.cursorStyle"),
        Some(json!("bar"))
    );
}

#[test]
fn an_order_list_drops_missing_ids_and_appends_siblings_it_lacks() {
    let local = document(vec![
        snippet("a", "1"),
        snippet("new-here", "2"),
        item(ItemKind::Order, "snippets", json!(["a", "new-here"])),
    ]);
    let remote = document(vec![
        snippet("a", "1"),
        snippet("b", "3"),
        item(ItemKind::Order, "snippets", json!(["b", "gone", "a"])),
    ]);
    let outcome = merge(&Base::empty(), &local, &remote, &stamp());
    assert_eq!(
        value_of(&outcome.document, ItemKind::Order, "snippets"),
        Some(json!(["b", "a", "new-here"]))
    );
}

#[test]
fn tombstones_expire_after_ninety_days() {
    let mut remote = document(vec![]);
    remote
        .tombstones
        .push(tombstone("old", NOW - 91 * 24 * 60 * 60 * 1000));
    remote.tombstones.push(tombstone("recent", NOW - 1));
    let outcome = merge(&Base::empty(), &document(vec![]), &remote, &stamp());
    let ids: Vec<&str> = outcome
        .document
        .tombstones
        .iter()
        .map(|t| t.id.as_str())
        .collect();
    assert_eq!(ids, ["recent"]);
}

#[test]
fn dangling_references_are_cleared_and_listed() {
    let mut web = host("web", 22);
    web.value["groupId"] = json!("missing-group");
    web.value["jumpHost"] = json!("missing-host");
    let mut deploy = snippet("deploy", "x");
    deploy.value["hostIds"] = json!(["web", "missing-host"]);
    let outcome = merge(
        &Base::empty(),
        &document(vec![]),
        &document(vec![web, deploy]),
        &stamp(),
    );
    let web = value_of(&outcome.document, ItemKind::Host, "web").unwrap();
    assert_eq!(web["groupId"], Value::Null);
    assert_eq!(web["jumpHost"], Value::Null);
    let deploy = value_of(&outcome.document, ItemKind::Snippet, "deploy").unwrap();
    assert_eq!(deploy["hostIds"], json!(["web"]));
    let problems: Vec<RepairProblem> = outcome.notices.iter().map(|n| n.problem).collect();
    assert_eq!(
        problems,
        [
            RepairProblem::MovedToTop,
            RepairProblem::JumpHostCleared,
            RepairProblem::SnippetHostRemoved
        ]
    );
    // The repaired Host sits at the top level.
    assert_eq!(
        value_of(&outcome.document, ItemKind::Order, "hosts:root"),
        Some(json!(["web"]))
    );
}

#[test]
fn a_jump_host_loop_made_on_two_computers_is_broken_at_the_lowest_id() {
    // Base: a and b reach nobody. Here a → b; there b → a.
    let base = Base::of(&document(vec![host("a", 22), host("b", 22)]));
    let mut a = host("a", 22);
    a.value["jumpHost"] = json!("b");
    let mut b = host("b", 22);
    b.value["jumpHost"] = json!("a");
    let local = document(vec![a, host("b", 22)]);
    let remote = document(vec![host("a", 22), b]);
    let outcome = merge(&base, &local, &remote, &stamp());
    assert!(outcome.conflicts.is_empty());
    assert_eq!(
        value_of(&outcome.document, ItemKind::Host, "a").unwrap()["jumpHost"],
        Value::Null
    );
    assert_eq!(
        value_of(&outcome.document, ItemKind::Host, "b").unwrap()["jumpHost"],
        "a"
    );
    assert_eq!(outcome.notices[0].problem, RepairProblem::LoopBroken);
}

#[test]
fn a_group_loop_is_broken_at_the_lowest_id() {
    let group = |id: &str, parent: &str| {
        item(
            ItemKind::Group,
            id,
            json!({ "id": id, "name": id, "parentId": parent }),
        )
    };
    let outcome = merge(
        &Base::empty(),
        &document(vec![]),
        &document(vec![group("x", "y"), group("y", "x")]),
        &stamp(),
    );
    assert_eq!(
        value_of(&outcome.document, ItemKind::Group, "x").unwrap()["parentId"],
        Value::Null
    );
    assert_eq!(
        value_of(&outcome.document, ItemKind::Group, "y").unwrap()["parentId"],
        "x"
    );
    assert_eq!(
        value_of(&outcome.document, ItemKind::Order, "groups:root"),
        Some(json!(["x"]))
    );
    assert_eq!(
        value_of(&outcome.document, ItemKind::Order, "groups:x"),
        Some(json!(["y"]))
    );
}

#[test]
fn the_hash_ignores_key_order() {
    use sshastra_core::sync::merge::item_hash;
    let a: Value = serde_json::from_str(r#"{"b":1,"a":{"y":2,"x":[1,{"q":1,"p":2}]}}"#).unwrap();
    let b: Value = serde_json::from_str(r#"{"a":{"x":[1,{"p":2,"q":1}],"y":2},"b":1}"#).unwrap();
    assert_eq!(item_hash(&a), item_hash(&b));
    assert_ne!(item_hash(&a), item_hash(&json!({ "b": 2 })));
    assert_eq!(item_hash(&a).len(), 64);
}
