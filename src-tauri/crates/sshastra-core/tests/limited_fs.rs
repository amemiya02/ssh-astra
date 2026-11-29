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
    PermissionChange, PermissionScope, RemoteFs, StagedRemoteWrite, Transfer, TransferQueue,
    TransferState,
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
        assert_eq!(
            b.fs.write_file("/srv/files/hello.txt", b"x").await,
            Err(FsError::PermissionDenied("/srv/files/hello.txt".into())),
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
        assert_eq!(
            b.fs.create_dir("/srv/files/new").await,
            Err(FsError::PermissionDenied("/srv/files/new".into())),
            "{}",
            b.name
        );
        let entries = b.fs.list_dir(&root).await.unwrap();
        assert_eq!(names(&entries), ["dangling", "new file", "new folder"]);
    }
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
        assert_eq!(
            b.fs.rename("/srv/files/hello.txt", "/srv/files/bye.txt")
                .await,
            Err(FsError::PermissionDenied("/srv/files/hello.txt".into())),
            "{}",
            b.name
        );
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
        assert_eq!(
            files::remove_tree(fs, "/srv/files/hello.txt").await,
            Err(FsError::PermissionDenied("/srv/files/hello.txt".into())),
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
        assert_eq!(
            fs.set_permissions("/srv/files/hello.txt", 0o777).await,
            Err(FsError::PermissionDenied("/srv/files/hello.txt".into())),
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
