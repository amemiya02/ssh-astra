//! Limited file access against a real OpenSSH server without an SFTP
//! subsystem (`nosftp` in `tests/sshd/docker-compose.yml`). Each behaviour
//! test runs the same assertions on SFTP (the `ssh` server) and on Limited
//! file access, for what Limited file access supports. Both servers hold the
//! fixed `/srv/files` tree; each test works in its own scratch directory
//! under tester's home. Skipped when Docker is unavailable.

mod support;

use std::path::Path;
use std::sync::{mpsc, Arc};
use std::time::Duration;

use sshastra_core::files::{
    self, DiskFs, FileKind, FsCapabilities, FsError, HostFiles, KeptMetadata, OpenRemote,
    PermissionChange, PermissionScope, RemoteFs, StagedRemoteWrite, SymlinkOrder, Transfer,
    TransferQueue, TransferState,
};
use sshastra_core::hosts::{Host, HostAuth, HostId};
use sshastra_core::known_hosts::KnownHosts;
use sshastra_core::ssh::{
    BoxFuture, Connection, ConnectionManager, HostKeyDecision, HostKeyPrompt, PasswordPrompt,
    Prompter, Secret,
};
use support::{Service, Sshd};

struct Trusting(&'static str);

impl Prompter for Trusting {
    fn confirm_host_key(&self, _: HostKeyPrompt) -> BoxFuture<'_, HostKeyDecision> {
        Box::pin(async { HostKeyDecision::SaveAndTrust })
    }

    fn password(&self, _: PasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        Box::pin(async move { Some(Secret::new(self.0)) })
    }
}

fn host(sshd: &Sshd) -> Host {
    Host {
        id: HostId::from(format!("limited-{:?}", sshd.service)),
        name: "limited".into(),
        tags: Vec::new(),
        icon: None,
        detected_os: None,
        color: None,
        address: sshd.host.clone(),
        port: sshd.port,
        user: sshd.user.into(),
        auth: HostAuth::Password,
        jump_host: None,
        group_id: None,
        terminal_scheme: None,
        identities_only: false,
        forward_agent: false,
        forward_x11: false,
        allow_legacy_algorithms: false,
        open_on_startup: false,
        agent_access: Default::default(),
        proxy: Default::default(),
        keepalive_seconds: None,
        post_login_commands: Vec::new(),
        terminal_charset: None,
        terminal_backspace: None,
        default_directory: None,
        forwards: Vec::new(),
        bookmarks: Vec::new(),
        open_ssh_source: None,
        durable_terminal: false,
        in_terminal_downloads: Default::default(),
        notes: String::new(),
        elevated_files: false,
        port_knock: None,
        terminal: Default::default(),
    }
}

struct Backend {
    name: &'static str,
    fs: Arc<dyn RemoteFs>,
    sshd: Sshd,
    connection: Arc<Connection>,
    manager: ConnectionManager,
    host: Host,
    _dir: tempfile::TempDir,
}

async fn connect(sshd: &Sshd) -> (ConnectionManager, Host, Arc<Connection>, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let manager = ConnectionManager::new(KnownHosts::new(dir.path().join("known_hosts")));
    let host = host(sshd);
    let connection = manager
        .connect(&host, Arc::new(Trusting(sshd.password)))
        .await
        .unwrap();
    (manager, host, connection, dir)
}

async fn backend(name: &'static str, service: Service) -> Option<Backend> {
    let sshd = support::sshd(service)?;
    let (manager, host, connection, dir) = connect(&sshd).await;
    let (fs, _) = connection.open_files().await.unwrap().into_shared();
    Some(Backend {
        name,
        fs,
        sshd,
        connection,
        manager,
        host,
        _dir: dir,
    })
}

/// SFTP, then Limited file access; `None` without Docker.
async fn backends() -> Option<[Backend; 2]> {
    Some([
        backend("sftp", Service::Ssh).await?,
        backend("limited", Service::NoSftp).await?,
    ])
}

impl Backend {
    /// A fresh, empty directory for this test.
    async fn scratch(&self) -> String {
        let root = format!("/home/tester/limited-{}", uuid::Uuid::new_v4());
        self.fs.create_dir(&root).await.unwrap();
        root
    }
}

fn names(entries: &[files::FileEntry]) -> Vec<String> {
    let mut names: Vec<_> = entries.iter().map(|e| e.name.clone()).collect();
    names.sort();
    names
}

#[tokio::test(flavor = "multi_thread")]
async fn files_open_over_sftp_unless_the_server_has_none() {
    let Some([sftp, limited]) = backends().await else {
        return;
    };
    assert!(matches!(
        sftp.connection.open_files().await.unwrap(),
        HostFiles::Sftp(_)
    ));
    assert!(matches!(
        limited.connection.open_files().await.unwrap(),
        HostFiles::Limited(_)
    ));
    assert_eq!(
        limited.connection.open_sftp().await.err(),
        Some(FsError::SftpUnavailable)
    );
    assert!(!sftp.fs.capabilities().limited);
    assert_eq!(
        limited.fs.capabilities(),
        FsCapabilities {
            rename: true,
            permissions: true,
            search: false,
            archive: false,
            resume: false,
            packed: false,
            environment: true,
            symlink: true,
            limited: true,
        }
    );
    // Transfers and edits take the Host's shared session the same way.
    for backend in [&sftp, &limited] {
        let shared = backend.manager.live_files(&backend.host.id).await.unwrap();
        assert_eq!(
            shared.capabilities().limited,
            backend.name == "limited",
            "{}",
            backend.name
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn home_and_environment_come_from_the_host() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        assert_eq!(b.fs.home().await.unwrap(), "/home/tester", "{}", b.name);
        assert_eq!(
            b.fs.environment_variable("HOME").await.unwrap().as_deref(),
            Some("/home/tester"),
            "{}",
            b.name
        );
        assert_eq!(
            b.fs.environment_variable("$(id)").await,
            Err(FsError::InvalidName)
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn listing_a_directory_gives_each_entry_with_its_metadata() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let entries = b.fs.list_dir("/srv/files").await.unwrap();
        assert_eq!(
            names(&entries),
            [
                ".hidden",
                "dangling",
                "docs",
                "docs-link",
                "hello.txt",
                "locked",
                "many"
            ],
            "{}",
            b.name
        );
        let entry = |name: &str| entries.iter().find(|e| e.name == name).unwrap();
        let hello = entry("hello.txt");
        assert_eq!(hello.kind, FileKind::File);
        assert_eq!(hello.size, 6);
        assert!(!hello.size_unknown);
        assert_eq!(hello.permissions, Some(0o640));
        assert_eq!(hello.modified, Some(1_704_164_645), "{}", b.name);
        assert_eq!((hello.uid, hello.gid), (Some(0), Some(0)));
        assert_eq!(entry("docs").kind, FileKind::Dir);
        assert_eq!(entry("locked").permissions, Some(0o700));
        let link = entry("docs-link");
        assert_eq!(
            (link.kind, link.link_target),
            (FileKind::Symlink, Some(FileKind::Dir))
        );
        let dangling = entry("dangling");
        assert_eq!(
            (dangling.kind, dangling.link_target),
            (FileKind::Symlink, None)
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn stat_follows_symlinks_and_lstat_does_not() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let stat = b.fs.stat("/srv/files/hello.txt").await.unwrap();
        assert_eq!(
            (stat.kind, stat.size, stat.modified, stat.permissions),
            (FileKind::File, 6, Some(1_704_164_645), Some(0o640)),
            "{}",
            b.name
        );
        assert_eq!(
            b.fs.stat("/srv/files/docs-link").await.unwrap().kind,
            FileKind::Dir
        );
        assert_eq!(
            b.fs.lstat("/srv/files/docs-link").await.unwrap().kind,
            FileKind::Symlink
        );
        assert_eq!(
            b.fs.stat("/srv/files/nope").await,
            Err(FsError::NotFound("/srv/files/nope".into())),
            "{}",
            b.name
        );
        assert!(
            matches!(
                b.fs.stat("/srv/files/dangling").await,
                Err(FsError::NotFound(_))
            ),
            "{}",
            b.name
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn browse_resolves_the_path_or_says_why_it_cannot() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let fs = b.fs.as_ref();
        assert_eq!(files::browse(fs, "").await.unwrap().path, "/home/tester");
        assert_eq!(files::browse(fs, "~").await.unwrap().path, "/home/tester");
        assert_eq!(
            files::browse(fs, "/srv/files/docs/../many/")
                .await
                .unwrap()
                .path,
            "/srv/files/many"
        );
        let via_link = files::browse(fs, "/srv/files/docs-link").await.unwrap();
        assert_eq!(via_link.path, "/srv/files/docs", "{}", b.name);
        assert_eq!(
            names(&via_link.entries),
            ["file-link", "folder-link", "nested", "readme.txt"]
        );
        assert!(
            matches!(
                files::browse(fs, "/srv/files/nope").await,
                Err(FsError::NotFound(_))
            ),
            "{}",
            b.name
        );
        assert!(
            matches!(
                files::browse(fs, "/srv/files/locked").await,
                Err(FsError::PermissionDenied(_))
            ),
            "{}",
            b.name
        );
        assert_eq!(
            files::browse(fs, "/srv/files/hello.txt").await,
            Err(FsError::NotADirectory("/srv/files/hello.txt".into()))
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_directory_of_ten_thousand_entries_lists_in_full() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let started = std::time::Instant::now();
        let listing = files::browse(b.fs.as_ref(), "/srv/files/many")
            .await
            .unwrap();
        eprintln!("{}: 10,000 entries in {:?}", b.name, started.elapsed());
        assert_eq!(listing.entries.len(), 10_000);
        assert!(listing.entries.iter().all(|e| !e.size_unknown));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn folder_sizes_total_nested_files() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let (_cancel, cancelled) = tokio::sync::oneshot::channel();
        assert_eq!(
            b.fs.folder_size("/srv/files/docs", cancelled)
                .await
                .unwrap(),
            Some(15),
            "{}",
            b.name
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_whole_file_is_written_and_read_back() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let root = b.scratch().await;
        let path = files::join(&root, "write.txt");
        b.fs.write_file(&path, b"first, longer contents\n")
            .await
            .unwrap();
        b.fs.write_file(&path, b"second\n").await.unwrap();
        assert_eq!(b.fs.read_file(&path).await.unwrap(), b"second\n");
        b.fs.write_file(&path, b"").await.unwrap();
        assert_eq!(b.fs.read_file(&path).await.unwrap(), b"");
        assert_eq!(b.fs.read_file("/srv/files/.hidden").await.unwrap(), b"x");
        assert_eq!(
            b.fs.read_file("/srv/files/hello.txt").await,
            Err(FsError::PermissionDenied("/srv/files/hello.txt".into())),
            "{}",
            b.name
        );
        assert_eq!(
            b.fs.read_file("/srv/files/nope").await,
            Err(FsError::NotFound("/srv/files/nope".into())),
            "{}",
            b.name
        );
        let locked = files::join(&b.sshd.locked_folder(&root), "hello.txt");
        assert_eq!(
            b.fs.write_file(&locked, b"x").await,
            Err(FsError::PermissionDenied(locked.clone())),
            "{}",
            b.name
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn creating_files_and_folders_never_replaces_anything() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let root = b.scratch().await;
        let file = files::join(&root, "new file");
        b.fs.create_empty_file(&file).await.unwrap();
        b.fs.write_file(&file, b"keep me").await.unwrap();
        assert_eq!(
            b.fs.create_empty_file(&file).await,
            Err(FsError::AlreadyExists(file.clone())),
            "{}",
            b.name
        );
        assert_eq!(b.fs.read_file(&file).await.unwrap(), b"keep me");

        let link = files::join(&root, "dangling");
        b.sshd.run_as_tester(&format!("ln -s absent '{link}'"));
        assert_eq!(
            b.fs.create_empty_file(&link).await,
            Err(FsError::AlreadyExists(link.clone())),
            "{}",
            b.name
        );
        assert!(b.fs.create_new(&link, false).await.is_err(), "{}", b.name);
        assert_eq!(b.fs.lstat(&link).await.unwrap().kind, FileKind::Symlink);

        let folder = files::join(&root, "new folder");
        b.fs.create_dir(&folder).await.unwrap();
        assert_eq!(
            b.fs.create_dir(&folder).await,
            Err(FsError::AlreadyExists(folder.clone()))
        );
        let locked = b.sshd.locked_folder(&root);
        let refused = files::join(&locked, "new");
        assert_eq!(
            b.fs.create_dir(&refused).await,
            Err(FsError::PermissionDenied(refused.clone())),
            "{}",
            b.name
        );
        b.sshd.run_as_root(&format!("rm -r '{locked}'"));
        let entries = b.fs.list_dir(&root).await.unwrap();
        assert_eq!(names(&entries), ["dangling", "new file", "new folder"]);
    }
}

/// A tree with a file, an executable, a private folder and a symlink, in
/// `dir/tree`; what `describe` should print for it and any copy of it.
fn make_tree(b: &Backend, dir: &str) -> String {
    b.sshd.run_as_tester(&format!(
        "cd '{dir}' && mkdir -p tree/private && printf 'hello' > tree/a.txt && \
         printf '#!/bin/sh' > tree/run.sh && chmod 751 tree/run.sh && \
         printf 'secret' > tree/private/key && chmod 600 tree/private/key && \
         chmod 700 tree/private && ln -s a.txt tree/link && \
         touch -d '2024-01-02 03:04:05' tree/a.txt"
    ));
    describe(b, &format!("{dir}/tree"))
}

/// Each entry under `path` with its kind, mode, time (files) and contents
/// or link target.
fn describe(b: &Backend, path: &str) -> String {
    b.sshd.run_as_tester(&format!(
        "cd '{path}' && find . | LC_ALL=C sort | while read -r p; do \
           if [ -L \"$p\" ]; then echo \"$p link $(readlink \"$p\")\"; \
           elif [ -d \"$p\" ]; then echo \"$p dir $(stat -c %a \"$p\")\"; \
           else echo \"$p file $(stat -c '%a %Y' \"$p\") $(cat \"$p\")\"; fi; done"
    ))
}

#[tokio::test(flavor = "multi_thread")]
async fn the_host_copies_files_and_folders_keeping_contents_and_modes() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let root = b.scratch().await;
        let tree = make_tree(b, &root);
        assert!(tree.contains("./link link a.txt\n") && tree.contains("./private/key file 600 "));
        assert!(
            tree.contains("./a.txt file 644 1704164645 hello\n"),
            "{tree}"
        );
        let copy = files::join(&root, "copy");
        assert_eq!(
            files::copy_entry(b.fs.as_ref(), &files::join(&root, "tree"), &copy).await,
            Ok(files::CopyRoute::Host),
            "{}",
            b.name
        );
        assert_eq!(describe(b, &copy), tree, "{}", b.name);

        let file = files::join(&root, "a copy.txt");
        let script = files::join(&root, "tree/run.sh");
        let copied = files::copy_entry(b.fs.as_ref(), &script, &file).await;
        assert_eq!(copied, Ok(files::CopyRoute::Host), "{}", b.name);
        assert_eq!(
            b.sshd
                .run_as_tester(&format!("stat -c %a '{file}'; cat '{file}'")),
            "751\n#!/bin/sh"
        );
        // No staging folder is left behind.
        let entries = b.fs.list_dir(&root).await.unwrap();
        assert_eq!(
            names(&entries),
            ["a copy.txt", "copy", "tree"],
            "{}",
            b.name
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_copy_never_replaces_what_is_there_nor_goes_into_itself() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let root = b.scratch().await;
        make_tree(b, &root);
        let tree = files::join(&root, "tree");
        let taken = files::join(&root, "taken");
        b.fs.write_file(&taken, b"keep me").await.unwrap();
        for copy in [
            files::copy_entry(b.fs.as_ref(), &tree, &taken),
            files::copy_entry(b.fs.as_ref(), &files::join(&tree, "a.txt"), &taken),
        ] {
            assert_eq!(
                copy.await,
                Err(FsError::AlreadyExists(taken.clone())),
                "{}",
                b.name
            );
        }
        assert_eq!(b.fs.read_file(&taken).await.unwrap(), b"keep me");
        // The Host's own copy refuses as well, even without the check before it.
        let a = files::join(&tree, "a.txt");
        assert_eq!(
            b.fs.copy_on_host(&a, &taken).await,
            Err(FsError::AlreadyExists(taken.clone())),
            "{}",
            b.name
        );
        assert_eq!(
            files::copy_through(b.fs.as_ref(), &a, &taken).await,
            Err(FsError::AlreadyExists(taken.clone())),
            "{}",
            b.name
        );
        assert_eq!(b.fs.read_file(&taken).await.unwrap(), b"keep me");

        let inside = files::join(&tree, "private/tree");
        assert_eq!(
            files::copy_entry(b.fs.as_ref(), &tree, &inside).await,
            Err(FsError::CopyIntoItself(inside.clone()))
        );
        // Through a link to the folder, or `..`, it is still inside.
        let linked = files::join(&root, "tree-link");
        b.fs.create_symlink(&tree, &linked).await.unwrap();
        for into in [
            files::join(&linked, "private/copy"),
            files::join(&root, "tree/private/../copy"),
        ] {
            assert!(
                matches!(
                    files::copy_entry(b.fs.as_ref(), &tree, &into).await,
                    Err(FsError::CopyIntoItself(_))
                ),
                "{} {into}",
                b.name
            );
            assert!(
                matches!(
                    files::copy_through(b.fs.as_ref(), &tree, &into).await,
                    Err(FsError::CopyIntoItself(_))
                ),
                "{} {into}",
                b.name
            );
        }
        b.fs.remove_file(&linked).await.unwrap();
        let missing = files::join(&root, "missing");
        assert!(matches!(
            files::copy_entry(b.fs.as_ref(), &missing, &files::join(&root, "x")).await,
            Err(FsError::NotFound(_))
        ));
        let entries = b.fs.list_dir(&root).await.unwrap();
        assert_eq!(names(&entries), ["taken", "tree"], "{}", b.name);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn without_commands_a_copy_goes_through_this_computer_alike() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let root = b.scratch().await;
        let tree = make_tree(b, &root);
        let copy = files::join(&root, "copy");
        files::copy_through(b.fs.as_ref(), &files::join(&root, "tree"), &copy)
            .await
            .unwrap();
        assert_eq!(describe(b, &copy), tree, "{}", b.name);
        let entries = b.fs.list_dir(&root).await.unwrap();
        assert_eq!(names(&entries), ["copy", "tree"], "{}", b.name);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn symlinks_are_created_pointing_where_asked_never_over_anything() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let root = b.scratch().await;
        let target = files::join(&root, "target.txt");
        b.fs.write_file(&target, b"pointed at").await.unwrap();
        let absolute = files::join(&root, "absolute");
        b.fs.create_symlink(&target, &absolute).await.unwrap();
        let relative = files::join(&root, "relative");
        b.fs.create_symlink("target.txt", &relative).await.unwrap();
        let dangling = files::join(&root, "dangling");
        b.fs.create_symlink("nowhere", &dangling).await.unwrap();
        for (link, points_to) in [
            (&absolute, target.as_str()),
            (&relative, "target.txt"),
            (&dangling, "nowhere"),
        ] {
            assert_eq!(
                b.fs.read_link(link).await.as_deref(),
                Ok(points_to),
                "{}",
                b.name
            );
            assert_eq!(b.fs.lstat(link).await.unwrap().kind, FileKind::Symlink);
        }
        assert_eq!(b.fs.read_file(&relative).await.unwrap(), b"pointed at");
        assert_eq!(
            b.fs.create_symlink("elsewhere", &target).await,
            Err(FsError::AlreadyExists(target.clone())),
            "{}",
            b.name
        );
        assert_eq!(b.fs.read_file(&target).await.unwrap(), b"pointed at");
        let entries = b.fs.list_dir(&root).await.unwrap();
        assert_eq!(
            names(&entries),
            ["absolute", "dangling", "relative", "target.txt"],
            "{}",
            b.name
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_wrong_guess_of_the_servers_symlink_order_still_makes_the_right_link() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let (_manager, _host, connection, _dir) = connect(&sshd).await;
    let fs = connection.open_sftp().await.unwrap();
    let root = format!("/home/tester/limited-{}", uuid::Uuid::new_v4());
    fs.create_dir(&root).await.unwrap();
    let target = files::join(&root, "target.txt");
    fs.write_file(&target, b"x").await.unwrap();
    // OpenSSH takes the target first; send the draft's order to it, as to a
    // server announcing no OpenSSH extensions.
    for (target, name) in [(target.as_str(), "existing"), ("not-there-yet", "dangling")] {
        let link = files::join(&root, name);
        fs.create_symlink_in_order(SymlinkOrder::LinkFirst, target, &link)
            .await
            .unwrap();
        assert_eq!(fs.read_link(&link).await.as_deref(), Ok(target));
    }
    let entries = fs.list_dir(&root).await.unwrap();
    assert_eq!(names(&entries), ["dangling", "existing", "target.txt"]);
    let home = fs.list_dir("/home/tester").await.unwrap();
    assert!(
        !home.iter().any(|e| e.name == "not-there-yet"),
        "no stray link at the target"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_symlink_never_leaves_a_link_at_the_target() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let (_manager, _host, connection, _dir) = connect(&sshd).await;
    let fs = connection.open_sftp().await.unwrap();
    let root = format!("/home/tester/limited-{}", uuid::Uuid::new_v4());
    fs.create_dir(&root).await.unwrap();
    let existing = files::join(&root, "target.txt");
    fs.write_file(&existing, b"x").await.unwrap();
    let missing = files::join(&root, "job");
    // The link's folder is missing, so the server refuses either order.
    let link = files::join(&root, "nodir/x");
    for order in [SymlinkOrder::TargetFirst, SymlinkOrder::LinkFirst] {
        for target in [missing.as_str(), existing.as_str()] {
            assert!(
                fs.create_symlink_in_order(order, target, &link)
                    .await
                    .is_err(),
                "{order:?} {target}"
            );
        }
    }
    assert_eq!(
        names(&fs.list_dir(&root).await.unwrap()),
        ["target.txt"],
        "nothing made at either target"
    );
    assert_eq!(fs.read_file(&existing).await.unwrap(), b"x");
}

#[tokio::test(flavor = "multi_thread")]
async fn renaming_moves_an_entry_but_never_over_another() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let root = b.scratch().await;
        let (old, new, other) = (
            files::join(&root, "old"),
            files::join(&root, "new"),
            files::join(&root, "other"),
        );
        b.fs.create_dir(&old).await.unwrap();
        b.fs.create_dir(&other).await.unwrap();
        b.fs.rename(&old, &new).await.unwrap();
        assert_eq!(
            names(&b.fs.list_dir(&root).await.unwrap()),
            ["new", "other"]
        );
        assert_eq!(
            b.fs.rename(&new, &other).await,
            Err(FsError::AlreadyExists(other.clone())),
            "{}",
            b.name
        );
        let locked = b.sshd.locked_folder(&root);
        let hello = files::join(&locked, "hello.txt");
        assert_eq!(
            b.fs.rename(&hello, &files::join(&locked, "bye.txt")).await,
            Err(FsError::PermissionDenied(hello.clone())),
            "{}",
            b.name
        );
        b.sshd.run_as_root(&format!("rm -r '{locked}'"));
        assert_eq!(
            names(&b.fs.list_dir(&root).await.unwrap()),
            ["new", "other"]
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn deleting_removes_a_tree_but_never_what_its_links_point_to() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let root = b.scratch().await;
        b.sshd.run_as_tester(&format!(
            "cd '{root}' && mkdir -p tree/sub/deeper keep && echo a > tree/a.txt \
             && echo b > tree/sub/b.txt && echo k > keep/kept.txt \
             && ln -s ../keep tree/outside-link && ln -s keep link"
        ));
        let fs = b.fs.as_ref();
        let tree = files::join(&root, "tree");
        assert_eq!(files::count_tree(fs, &tree).await.unwrap(), 6, "{}", b.name);
        files::remove_tree(fs, &tree).await.unwrap();
        files::remove_tree(fs, &files::join(&root, "link"))
            .await
            .unwrap();
        assert_eq!(names(&fs.list_dir(&root).await.unwrap()), ["keep"]);
        assert_eq!(
            names(&fs.list_dir(&files::join(&root, "keep")).await.unwrap()),
            ["kept.txt"]
        );
        let hello = files::join(&b.sshd.locked_folder(&root), "hello.txt");
        assert_eq!(
            files::remove_tree(fs, &hello).await,
            Err(FsError::PermissionDenied(hello.clone())),
            "{}",
            b.name
        );
        assert_eq!(
            files::remove_tree(fs, "/srv/files/nope").await,
            Err(FsError::NotFound("/srv/files/nope".into()))
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn permissions_and_ownership_change_exactly_as_asked() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let root = b.scratch().await;
        b.sshd.run_as_tester(&format!(
            "cd '{root}' && echo x > script.sh && chmod 644 script.sh && mkdir dir \
             && mkdir -p tree/sub && touch tree/sub/file && chmod 2750 tree \
             && chmod 700 tree/sub && chmod 640 tree/sub/file && ln -s ../dir tree/dir-link"
        ));
        let fs = b.fs.as_ref();
        let script = files::join(&root, "script.sh");
        let dir = files::join(&root, "dir");
        fs.set_permissions(&script, 0o750).await.unwrap();
        fs.set_permissions(&dir, 0o1777).await.unwrap();
        assert_eq!(fs.stat(&script).await.unwrap().permissions, Some(0o750));
        assert_eq!(fs.stat(&dir).await.unwrap().permissions, Some(0o1777));
        let hello = files::join(&b.sshd.locked_folder(&root), "hello.txt");
        assert_eq!(
            fs.set_permissions(&hello, 0o777).await,
            Err(FsError::PermissionDenied(hello.clone())),
            "{}",
            b.name
        );

        let tree = files::join(&root, "tree");
        files::change_permissions(
            fs,
            &tree,
            PermissionChange {
                mode: Some(0o700),
                scope: PermissionScope::Recursive,
                ..PermissionChange::default()
            },
        )
        .await
        .unwrap();
        for relative in ["tree", "tree/sub", "tree/sub/file"] {
            assert_eq!(
                fs.stat(&files::join(&root, relative))
                    .await
                    .unwrap()
                    .permissions,
                Some(0o700),
                "{}: {relative}",
                b.name
            );
        }
        assert_eq!(fs.stat(&dir).await.unwrap().permissions, Some(0o1777));

        let get = |command| b.sshd.run_as_tester(command).trim().parse::<u32>().unwrap();
        let (uid, gid, other_gid) = (
            get("id -u"),
            get("id -g"),
            get("getent group sftp-test | cut -d: -f3"),
        );
        let change = |uid, gid| PermissionChange {
            uid,
            gid,
            ..PermissionChange::default()
        };
        files::change_permissions(fs, &script, change(None, Some(other_gid)))
            .await
            .unwrap();
        let entry = |entries: Vec<files::FileEntry>| {
            entries.into_iter().find(|e| e.name == "script.sh").unwrap()
        };
        let changed = entry(fs.list_dir(&root).await.unwrap());
        assert_eq!((changed.uid, changed.gid), (Some(uid), Some(other_gid)));
        files::change_permissions(fs, &script, change(Some(uid), Some(gid)))
            .await
            .unwrap();
        let restored = entry(fs.list_dir(&root).await.unwrap());
        assert_eq!((restored.uid, restored.gid), (Some(uid), Some(gid)));
        assert_eq!(
            files::change_permissions(fs, &script, change(Some(0), None)).await,
            Err(FsError::PermissionDenied(script.clone())),
            "{}",
            b.name
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn kept_metadata_sets_the_time_and_mode() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let root = b.scratch().await;
        let path = files::join(&root, "kept");
        b.fs.write_file(&path, b"x").await.unwrap();
        b.fs.set_metadata(
            &path,
            KeptMetadata {
                modified: Some(1_600_000_000),
                permissions: Some(0o604),
            },
        )
        .await
        .unwrap();
        let stat = b.fs.stat(&path).await.unwrap();
        assert_eq!(
            (stat.modified, stat.permissions),
            (Some(1_600_000_000), Some(0o604)),
            "{}",
            b.name
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_staged_remote_write_replaces_the_file_and_keeps_its_permissions() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let root = b.scratch().await;
        let path = files::join(&root, "sample file");
        b.fs.write_file(&path, b"original").await.unwrap();
        b.fs.set_permissions(&path, 0o640).await.unwrap();
        let staged = StagedRemoteWrite::prepare(b.fs.clone(), &path, &[0xff, b'a'])
            .await
            .unwrap();
        assert_eq!(b.fs.read_file(&path).await.unwrap(), b"original");
        assert!(staged.publish(&|| true).await.unwrap(), "{}", b.name);
        assert_eq!(b.fs.read_file(&path).await.unwrap(), [0xff, b'a']);
        assert_eq!(b.fs.lstat(&path).await.unwrap().permissions, Some(0o640));
        assert_eq!(names(&b.fs.list_dir(&root).await.unwrap()), ["sample file"]);
    }
}

/// Names that need quoting: spaces, quotes, a line break, shell syntax, a
/// leading dash or space, an arrow like a symlink's, non-ASCII.
const AWKWARD: [&str; 10] = [
    "two words",
    "it's \"quoted\"",
    "line\nbreak",
    "$(touch pwned) `id` ;|&",
    "-rf",
    " leading space",
    "trailing space ",
    "a -> b",
    "back\\slash*?",
    "日本語 é",
];

#[tokio::test(flavor = "multi_thread")]
async fn awkward_names_are_listed_read_renamed_and_deleted_exactly() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let root = b.scratch().await;
        for (index, name) in AWKWARD.iter().enumerate() {
            let path = files::join(&root, name);
            b.fs.write_file(&path, name.as_bytes()).await.unwrap();
            let folder = files::join(&root, &format!("{name} {index}"));
            b.fs.create_dir(&folder).await.unwrap();
        }
        let link = files::join(&root, "link to a -> b");
        b.sshd
            .run_as_tester(&format!("cd '{root}' && ln -s 'a -> b' 'link to a -> b'"));

        let entries = b.fs.list_dir(&root).await.unwrap();
        assert_eq!(entries.len(), AWKWARD.len() * 2 + 1, "{}", b.name);
        for (index, name) in AWKWARD.iter().enumerate() {
            let file = entries.iter().find(|e| e.name == *name);
            let file = file.unwrap_or_else(|| panic!("{}: {name:?} missing", b.name));
            assert_eq!(
                (file.kind, file.size, file.size_unknown),
                (FileKind::File, name.len() as u64, false),
                "{}: {name:?}",
                b.name
            );
            let folder = format!("{name} {index}");
            assert!(
                entries
                    .iter()
                    .any(|e| e.name == folder && e.kind == FileKind::Dir),
                "{}: {folder:?}",
                b.name
            );
            let path = files::join(&root, name);
            assert_eq!(b.fs.read_file(&path).await.unwrap(), name.as_bytes());
            assert_eq!(b.fs.stat(&path).await.unwrap().size, name.len() as u64);
        }
        let symlink = entries.iter().find(|e| e.name == "link to a -> b").unwrap();
        assert_eq!(
            (symlink.kind, symlink.link_target),
            (FileKind::Symlink, Some(FileKind::File)),
            "{}",
            b.name
        );
        assert_eq!(
            b.fs.canonicalize(&link).await.unwrap(),
            files::join(&root, "a -> b"),
            "{}",
            b.name
        );
        let dir = files::join(&root, "line\nbreak 2");
        assert_eq!(b.fs.canonicalize(&dir).await.unwrap(), dir, "{}", b.name);

        for name in AWKWARD {
            let path = files::join(&root, name);
            let renamed = format!("{path}.renamed");
            b.fs.rename(&path, &renamed).await.unwrap();
            assert_eq!(b.fs.read_file(&renamed).await.unwrap(), name.as_bytes());
            b.fs.remove_file(&renamed).await.unwrap();
        }
        for (index, name) in AWKWARD.iter().enumerate() {
            files::remove_tree(
                b.fs.as_ref(),
                &files::join(&root, &format!("{name} {index}")),
            )
            .await
            .unwrap();
        }
        b.fs.remove_file(&link).await.unwrap();
        assert_eq!(b.fs.list_dir(&root).await.unwrap(), [], "{}", b.name);
        assert_eq!(
            b.sshd.run_as_tester("ls ~/pwned 2>/dev/null; echo done"),
            "done\n"
        );
    }
}

fn opener(b: &Backend) -> OpenRemote {
    let fs = b.fs.clone();
    Arc::new(move || {
        let fs = fs.clone();
        Box::pin(async move { Ok(fs) })
    })
}

async fn settle(queue: &TransferQueue) {
    let wait = async {
        loop {
            let all = queue.list();
            if all.iter().all(|t| t.state == TransferState::Done) {
                return;
            }
            if let Some(t) = all.iter().find(|t| {
                matches!(
                    t.state,
                    TransferState::Failed { .. } | TransferState::Cancelled
                )
            }) {
                panic!("transfer stopped: {t:#?}");
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(120), wait)
        .await
        .expect("transfers finish");
}

/// Every file under `root`, relative, with its contents.
fn tree(root: &Path) -> Vec<(String, Vec<u8>)> {
    let mut files = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                stack.push(path);
            } else {
                let rel = path
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .into_owned();
                files.push((rel, std::fs::read(&path).unwrap()));
            }
        }
    }
    files.sort();
    files
}

#[tokio::test(flavor = "multi_thread")]
async fn folders_upload_and_download_byte_for_byte() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let local = tempfile::tempdir().unwrap();
        let source = local.path().join("bundle");
        std::fs::create_dir_all(source.join("nested/deeper")).unwrap();
        let big: Vec<u8> = (0..3_000_000u32).map(|i| (i * 7 % 251) as u8).collect();
        std::fs::write(source.join("big.bin"), &big).unwrap();
        std::fs::write(source.join("empty"), b"").unwrap();
        for name in AWKWARD
            .iter()
            .filter(|name| !name.contains(['\\', '*', '?']))
        {
            std::fs::write(source.join("nested").join(name), name.as_bytes()).unwrap();
        }
        std::fs::write(source.join("nested/deeper/x.txt"), b"deep").unwrap();

        let (events, _rx) = mpsc::channel::<Transfer>();
        let queue = TransferQueue::new(Arc::new(DiskFs), move |t: &Transfer| {
            let _ = events.send(t.clone());
        });
        let root = b.scratch().await;
        queue.upload(opener(b), source.clone(), root.clone());
        settle(&queue).await;
        let uploaded = files::join(&root, "bundle");
        assert_eq!(
            b.fs.read_file(&files::join(&uploaded, "nested/deeper/x.txt"))
                .await
                .unwrap(),
            b"deep"
        );

        let back = tempfile::tempdir().unwrap();
        queue.download(opener(b), uploaded, back.path().to_path_buf());
        settle(&queue).await;
        assert_eq!(
            tree(&back.path().join("bundle")),
            tree(&source),
            "{}",
            b.name
        );
    }
}

/// What the Host itself says a folder's regular files add up to.
fn size_on_server(b: &Backend, path: &str) -> u64 {
    b.sshd
        .run_as_tester(&format!(
            "find '{path}' -type f -printf '%s\\n' | awk '{{s += $1}} END {{printf \"%.0f\", s}}'"
        ))
        .parse()
        .unwrap()
}

fn cancel_never() -> tokio::sync::oneshot::Receiver<()> {
    let (sender, cancelled) = tokio::sync::oneshot::channel();
    std::mem::forget(sender);
    cancelled
}

#[tokio::test(flavor = "multi_thread")]
async fn the_host_works_out_folder_sizes_as_a_walk_would_even_for_ten_thousand_files() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let root = b.scratch().await;
        make_tree(b, &root);
        let tree = files::join(&root, "tree");
        let expected = size_on_server(b, &tree);
        assert_eq!(expected, 5 + 9 + 6);
        assert_eq!(
            b.fs.folder_size(&tree, cancel_never()).await,
            Ok(Some(expected)),
            "{}",
            b.name
        );
        // Where the Host cannot, the panel walks the folder: the same answer.
        assert_eq!(
            files::folder_size_by_walking(b.fs.as_ref(), &tree).await,
            Ok(expected),
            "{}",
            b.name
        );

        let many = "/srv/files/many";
        let started = std::time::Instant::now();
        let size = b.fs.folder_size(many, cancel_never()).await;
        let took = started.elapsed();
        assert_eq!(size, Ok(Some(size_on_server(b, many))), "{}", b.name);
        assert!(took < Duration::from_secs(5), "{}: {took:?}", b.name);

        // A folder the Host cannot read falls back to the walk, which says why.
        assert_eq!(
            b.fs.folder_size("/srv/files/locked", cancel_never()).await,
            Err(FsError::PermissionDenied("/srv/files/locked".into())),
            "{}",
            b.name
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn checksums_match_the_hosts_whichever_way_they_are_worked_out() {
    let Some(backends) = backends().await else {
        return;
    };
    for b in &backends {
        let root = b.scratch().await;
        let path = files::join(&root, "data.bin");
        let data: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
        b.fs.write_file(&path, &data).await.unwrap();
        let expected = b
            .sshd
            .run_as_tester(&format!("sha256sum < '{path}' | cut -d' ' -f1"))
            .trim()
            .to_owned();
        assert_eq!(
            b.fs.checksum(&path, cancel_never()).await,
            Ok(Some(files::FileChecksum {
                sha256: expected.clone(),
                computed_by: files::ComputedBy::Host,
            })),
            "{}",
            b.name
        );
        assert_eq!(
            files::checksum_through(b.fs.as_ref(), &path).await,
            Ok(files::FileChecksum {
                sha256: expected,
                computed_by: files::ComputedBy::ThisComputer,
            }),
            "{}",
            b.name
        );
        let missing = files::join(&root, "missing");
        assert!(
            matches!(
                b.fs.checksum(&missing, cancel_never()).await,
                Err(FsError::NotFound(_))
            ),
            "{}",
            b.name
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn owner_names_and_free_space_come_from_sftp_and_are_unknown_without_it() {
    let Some([sftp, limited]) = backends().await else {
        return;
    };
    let root = sftp.scratch().await;
    let mine = files::join(&root, "mine.txt");
    sftp.fs.write_file(&mine, b"x").await.unwrap();
    for (path, file) in [("/srv/files", "hello.txt"), (root.as_str(), "mine.txt")] {
        let entry = sftp
            .fs
            .list_dir(path)
            .await
            .unwrap()
            .into_iter()
            .find(|e| e.name == file)
            .unwrap();
        let names = sftp.fs.owner_names(entry.uid, entry.gid).await.unwrap();
        let expected = sftp
            .sshd
            .run_as_tester(&format!("stat -c '%U %G' '{path}/{file}'"));
        assert_eq!(
            format!(
                "{} {}\n",
                names.user.unwrap_or_default(),
                names.group.unwrap_or_default()
            ),
            expected
        );
    }
    assert_eq!(
        sftp.fs.owner_names(Some(424_242), Some(424_242)).await,
        Ok(files::OwnerNames::default())
    );

    let space = sftp.fs.disk_space("/srv/files").await.unwrap().unwrap();
    let df = sftp
        .sshd
        .run_as_tester("df -B1 --output=size,avail /srv/files | tail -n 1");
    let [total, available]: [u64; 2] = df
        .split_whitespace()
        .map(|n| n.parse().unwrap())
        .collect::<Vec<_>>()
        .try_into()
        .unwrap();
    assert_eq!(space.total, total);
    // Other tests write meanwhile.
    assert!(
        space.available.abs_diff(available) < 256 << 20,
        "{space:?} {df}"
    );

    // Without SFTP the dialog shows the ids and "Unknown".
    assert_eq!(
        limited.fs.owner_names(Some(0), Some(0)).await,
        Ok(files::OwnerNames::default())
    );
    assert_eq!(limited.fs.disk_space("/srv/files").await, Ok(None));
}
