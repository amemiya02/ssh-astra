//! The import preview: parse a source, show what it offers, then save only
//! the entries the user checked, with their answer for names already taken.

use std::collections::BTreeSet;

use sshastra_core::host_import::{parse_csv, ImportProblem};
use sshastra_core::hosts::{CandidateStatus, HostStore, ImportChoices, NameClash};
use sshastra_core::ssh_config::{parse, ParseContext};

fn store() -> (tempfile::TempDir, HostStore) {
    let dir = tempfile::tempdir().unwrap();
    let store = HostStore::open(dir.path().join("hosts.json")).unwrap();
    (dir, store)
}

fn names(store: &HostStore) -> Vec<&str> {
    store.list().iter().map(|host| host.name.as_str()).collect()
}

fn choose(selected: &[usize], clash: NameClash) -> ImportChoices {
    ImportChoices {
        selected: selected.iter().copied().collect::<BTreeSet<_>>(),
        clash,
    }
}

const THREE: &str = "Name,Address,Username\nalpha,alpha.example.test,ops\nbeta,beta.example.test,ops\ngamma,gamma.example.test,ops\n";

#[test]
fn imports_only_the_checked_entries() {
    let (_dir, mut store) = store();
    let report = store
        .import_chosen(parse_csv(THREE), &choose(&[0, 2], NameClash::Skip))
        .unwrap();
    assert_eq!(report.imported, ["alpha", "gamma"]);
    assert!(report.skipped.is_empty());
    assert_eq!(names(&store), ["alpha", "gamma"]);
}

fn with_saved(names: &[&str]) -> (tempfile::TempDir, HostStore) {
    let (dir, mut store) = store();
    let csv: String = names
        .iter()
        .map(|name| format!("{name},saved.example.test,saved\n"))
        .collect();
    store
        .import_config(parse_csv(&format!("Name,Address,Username\n{csv}")))
        .unwrap();
    (dir, store)
}

fn address_of<'a>(store: &'a HostStore, name: &str) -> &'a str {
    &store
        .list()
        .iter()
        .find(|host| host.name == name)
        .unwrap()
        .address
}

#[test]
fn skip_leaves_a_taken_name_to_the_saved_host() {
    let (_dir, mut store) = with_saved(&["beta"]);
    let report = store
        .import_chosen(parse_csv(THREE), &choose(&[0, 1, 2], NameClash::Skip))
        .unwrap();
    assert_eq!(report.imported, ["alpha", "gamma"]);
    assert_eq!(report.skipped, ["beta"]);
    assert!(report.renamed.is_empty());
    assert_eq!(names(&store), ["beta", "alpha", "gamma"]);
    assert_eq!(address_of(&store, "beta"), "saved.example.test");
}

#[test]
fn rename_adds_a_taken_name_under_the_next_free_number() {
    // "beta (2)" is taken here, and "beta (3)" by another entry of the file.
    let (_dir, mut store) = with_saved(&["beta", "beta (2)"]);
    let csv =
        "Name,Address,Username\nbeta,beta.example.test,ops\nbeta (3),three.example.test,ops\n";
    let report = store
        .import_chosen(parse_csv(csv), &choose(&[0, 1], NameClash::Rename))
        .unwrap();
    assert_eq!(report.imported, ["beta (4)", "beta (3)"]);
    assert!(report.skipped.is_empty());
    assert_eq!(report.renamed.len(), 1);
    assert_eq!(
        (
            report.renamed[0].from.as_str(),
            report.renamed[0].to.as_str()
        ),
        ("beta", "beta (4)")
    );
    assert_eq!(address_of(&store, "beta"), "saved.example.test");
    assert_eq!(address_of(&store, "beta (4)"), "beta.example.test");
}

#[test]
fn an_unchecked_entry_is_neither_saved_nor_reported() {
    let (_dir, mut store) = with_saved(&["beta"]);
    let report = store
        .import_chosen(parse_csv(THREE), &choose(&[2], NameClash::Rename))
        .unwrap();
    assert_eq!(report.imported, ["gamma"]);
    assert!(report.skipped.is_empty() && report.renamed.is_empty());
    assert_eq!(names(&store), ["beta", "gamma"]);
}

#[test]
fn nothing_is_saved_until_the_choices_are_committed() {
    let (dir, store) = with_saved(&["beta"]);
    let preview = store.preview_import(&parse_csv(THREE));
    let statuses: Vec<_> = preview
        .hosts
        .iter()
        .map(|host| (host.name.as_str(), host.status))
        .collect();
    assert_eq!(
        statuses,
        [
            ("alpha", CandidateStatus::New),
            ("beta", CandidateStatus::NameTaken),
            ("gamma", CandidateStatus::New),
        ],
    );
    let reopened = HostStore::open(dir.path().join("hosts.json")).unwrap();
    assert_eq!(names(&reopened), ["beta"]);
}

fn ssh_config(text: &str) -> sshastra_core::host_import::ParsedConfig {
    parse(
        text,
        &ParseContext {
            local_user: "local".into(),
        },
        &mut |_| Ok(Vec::new()),
    )
}

const ROUTED: &str = "Host bastion\n    HostName bastion.example.test\n    User ops\n\nHost app\n    HostName app.internal\n    User ops\n    ProxyJump bastion\n";

#[test]
fn a_checked_host_brings_the_jump_host_it_needs() {
    let (_dir, mut store) = store();
    let parsed = ssh_config(ROUTED);
    let preview = store.preview_import(&parsed);
    assert_eq!(preview.hosts[1].jump_index, Some(0));
    let report = store
        .import_chosen(parsed, &choose(&[1], NameClash::Skip))
        .unwrap();
    assert_eq!(report.imported, ["bastion", "app"]);
    let bastion = store.list().iter().find(|h| h.name == "bastion").unwrap();
    let app = store.list().iter().find(|h| h.name == "app").unwrap();
    assert_eq!(app.jump_host.as_ref(), Some(&bastion.id));
}

#[test]
fn a_renamed_jump_host_stays_the_jump_host_of_its_source() {
    let (_dir, mut store) = with_saved(&["bastion"]);
    let saved = store.list()[0].id.clone();

    let report = store
        .import_chosen(ssh_config(ROUTED), &choose(&[0, 1], NameClash::Rename))
        .unwrap();
    assert_eq!(report.imported, ["bastion (2)", "app"]);
    let renamed = store
        .list()
        .iter()
        .find(|h| h.name == "bastion (2)")
        .unwrap()
        .id
        .clone();
    let app = store.list().iter().find(|h| h.name == "app").unwrap();
    assert_eq!(app.jump_host.as_ref(), Some(&renamed));

    // Unchecked, the saved Host of that name stands in for it.
    let (_dir, mut store) = with_saved(&["bastion"]);
    let saved_here = store.list()[0].id.clone();
    store
        .import_chosen(ssh_config(ROUTED), &choose(&[1], NameClash::Rename))
        .unwrap();
    assert_eq!(names(&store), ["bastion", "app"]);
    assert_eq!(store.list()[1].jump_host.as_ref(), Some(&saved_here));
    assert_ne!(saved, saved_here);
}

#[test]
fn a_later_entry_with_the_same_name_is_never_imported() {
    let (_dir, mut store) = store();
    let csv = "Name,Address,Username\nweb,one.example.test,ops\nweb,two.example.test,ops\n";
    let parsed = parse_csv(csv);
    assert_eq!(
        store.preview_import(&parsed).hosts[1].status,
        CandidateStatus::Duplicate
    );
    let report = store
        .import_chosen(parsed, &choose(&[0, 1], NameClash::Rename))
        .unwrap();
    assert_eq!(report.imported, ["web"]);
    assert_eq!(report.skipped, ["web"]);
    assert_eq!(address_of(&store, "web"), "one.example.test");
}

#[test]
fn the_preview_shows_each_hosts_partial_issues_on_it_and_the_rest_apart() {
    let (_dir, store) = store();
    let parsed = ssh_config(
        "Match user ops\n    Port 2200\n\nHost web\n    HostName web.example.test\n    User ops\n    LocalForward 8080\n\nHost db\n    HostName db.example.test\n    User ops\n",
    );
    let preview = store.preview_import(&parsed);
    let web = preview.hosts.iter().find(|h| h.name == "web").unwrap();
    let db = preview.hosts.iter().find(|h| h.name == "db").unwrap();
    assert!(!web.issues.is_empty());
    assert!(
        web.issues
            .iter()
            .all(|issue| issue.entry == "web" && !issue.dropped),
        "{preview:?}"
    );
    assert!(db.issues.is_empty());
    assert!(preview
        .issues
        .iter()
        .any(|issue| matches!(&issue.problem, ImportProblem::Unsupported { directive } if directive == "Match")));
}

/// Every source's partial issues show on the Host they concern.
#[test]
fn each_source_links_partial_issues_to_their_host() {
    use sshastra_core::host_import::{parse_mobaxterm, parse_putty, parse_securecrt, parse_xshell};
    use std::path::Path;

    let (_dir, store) = store();
    let sources = [
        (
            "mobaxterm",
            parse_mobaxterm(
                include_bytes!("fixtures/mobaxterm-sessions.mxtsessions"),
                "local",
            ),
        ),
        (
            "putty",
            parse_putty(include_bytes!("fixtures/putty-sessions.reg"), "local"),
        ),
        (
            "xshell",
            parse_xshell(
                [(
                    Path::new("Work/Build server.xsh"),
                    include_bytes!("fixtures/xshell-build.xsh").as_slice(),
                )],
                "local",
            ),
        ),
        (
            "securecrt",
            parse_securecrt(
                [
                    (
                        Path::new("Lab/Build.ini"),
                        include_bytes!("fixtures/securecrt-build.ini").as_slice(),
                    ),
                    (
                        Path::new("Lab/Default user.ini"),
                        b"S:\"Protocol Name\"=SSH2\nS:\"Hostname\"=host.example.test\n".as_slice(),
                    ),
                ],
                "local",
            ),
        ),
    ];
    for (source, parsed) in sources {
        let partial = parsed.issues.iter().filter(|issue| !issue.dropped).count();
        assert!(partial > 0, "{source}: the fixture has partial issues");
        let preview = store.preview_import(&parsed);
        let shown: usize = preview.hosts.iter().map(|host| host.issues.len()).sum();
        assert_eq!(shown, partial, "{source}: {preview:?}");
        assert!(preview.issues.iter().all(|issue| issue.dropped), "{source}");
    }

    // A line-based source: the issue goes to the session of its line.
    let parsed = parse_mobaxterm(
        b"[Bookmarks]\nSubRep=\nKnown=#109#0%known.example.test%22%ops\nGuess=#109#0%guess.example.test%22%\n",
        "local",
    );
    let preview = store.preview_import(&parsed);
    assert!(preview.hosts[0].issues.is_empty());
    assert_eq!(preview.hosts[1].name, "Guess");
    assert_eq!(
        preview.hosts[1].issues[0].problem,
        ImportProblem::MobaxtermDefaultUser
    );
}

#[test]
fn an_alias_already_imported_from_the_openssh_config_is_never_imported_again() {
    use sshastra_core::ssh_config::read_user_config;

    let home = tempfile::tempdir().unwrap();
    std::fs::create_dir(home.path().join(".ssh")).unwrap();
    std::fs::write(home.path().join(".ssh/config"), ROUTED).unwrap();
    let read = || {
        read_user_config(
            home.path(),
            &ParseContext {
                local_user: "local".into(),
            },
        )
        .unwrap()
    };
    let (_dir, mut store) = store();
    let report = store
        .import_open_ssh_chosen(read(), &choose(&[0], NameClash::Skip))
        .unwrap();
    assert_eq!(report.imported, ["bastion"]);
    let id = store.list()[0].id.clone();

    let user = read();
    let preview = store.preview_open_ssh(&user);
    let statuses: Vec<_> = preview.hosts.iter().map(|host| host.status).collect();
    assert_eq!(statuses, [CandidateStatus::Linked, CandidateStatus::New]);
    let report = store
        .import_open_ssh_chosen(user, &choose(&[0, 1], NameClash::Rename))
        .unwrap();
    assert_eq!(report.imported, ["app"]);
    assert_eq!(report.skipped, ["bastion"]);
    let app = store.list().iter().find(|h| h.name == "app").unwrap();
    assert_eq!(app.jump_host.as_ref(), Some(&id));
}
