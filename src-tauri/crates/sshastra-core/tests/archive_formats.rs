//! More archive formats against a real OpenSSH server in Docker: zip
//! creation, bz2 / xz / zst (and gz) extraction, the per-Connection tool
//! probe, and that no operation replaces an existing entry. Each test works
//! in its own scratch directory under tester's home. Skipped when Docker is
//! unavailable.

mod support;

use std::sync::Arc;

use sshastra_core::files::{self, ArchiveTools, FileKind, FsError, RemoteFs, SftpFs};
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

async fn connect(sshd: &Sshd) -> (Arc<Connection>, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let manager = ConnectionManager::new(KnownHosts::new(dir.path().join("known_hosts")));
    let host = Host {
        id: HostId::from("archive-formats".to_owned()),
        name: "archive-formats".into(),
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
    };
    let connection = manager
        .connect(&host, Arc::new(Trusting(sshd.password)))
        .await
        .unwrap();
    (connection, dir)
}

async fn scratch(sshd: &Sshd) -> (Arc<Connection>, SftpFs, String, tempfile::TempDir) {
    let (connection, dir) = connect(sshd).await;
    let fs = connection.open_sftp().await.unwrap();
    let root = format!("/home/tester/archives-{}", uuid::Uuid::new_v4());
    fs.create_dir(&root).await.unwrap();
    (connection, fs, root, dir)
}

fn names(entries: &[files::FileEntry]) -> Vec<String> {
    let mut names: Vec<_> = entries.iter().map(|e| e.name.clone()).collect();
    names.sort();
    names
}

#[tokio::test(flavor = "multi_thread")]
async fn the_tool_probe_runs_once_per_connection() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let (connection, _dir) = connect(&sshd).await;
    let first = connection.archive_tools().await.unwrap();
    let again = connection.archive_tools().await.unwrap();
    assert!(
        std::ptr::eq(first, again),
        "the second answer is the cached one"
    );
    assert_eq!(
        *first,
        ArchiveTools {
            tar: true,
            gzip: true,
            zip: true,
            unzip: true,
            bzip2: true,
            xz: true,
            zstd: true,
            mktemp: true,
            link: true,
        }
    );

    // Every File panel session on the Connection shares the answer.
    let fs = connection.open_sftp().await.unwrap();
    assert_eq!(fs.archive_tools().await.unwrap(), *first);
}

#[tokio::test(flavor = "multi_thread")]
async fn zip_round_trips_and_never_replaces_an_archive() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let (_connection, fs, root, _dir) = scratch(&sshd).await;
    let source_name = "-sp ace'\"$`[name]*";
    fs.write_file(&files::join(&root, source_name), b"special contents\0")
        .await
        .unwrap();
    fs.create_dir(&files::join(&root, "dir")).await.unwrap();
    fs.write_file(&files::join(&root, "dir/file"), b"nested")
        .await
        .unwrap();

    let archive_name = "packed ' $ [x].zip";
    let archive = files::join(&root, archive_name);
    fs.compress(&root, &[source_name.into(), "dir".into()], archive_name)
        .await
        .unwrap();
    let packed = fs.read_file(&archive).await.unwrap();
    assert!(packed.starts_with(b"PK"), "a zip file");

    assert_eq!(
        fs.compress(&root, &["dir".into()], archive_name).await,
        Err(FsError::AlreadyExists(archive.clone()))
    );
    assert_eq!(fs.read_file(&archive).await.unwrap(), packed);

    fs.extract_archive(&root, archive_name).await.unwrap();
    let folder = files::join(&root, "packed ' $ [x]");
    assert_eq!(
        fs.read_file(&files::join(&folder, source_name))
            .await
            .unwrap(),
        b"special contents\0"
    );
    assert_eq!(
        fs.read_file(&files::join(&folder, "dir/file"))
            .await
            .unwrap(),
        b"nested"
    );
}

/// Makes `archive` from `scratch/src` with `command` (run in `scratch`).
fn make(sshd: &Sshd, root: &str, command: &str) {
    sshd.run_as_tester(&format!(
        "set -e; cd '{root}'; mkdir -p src/sub; printf 'top' > src/top.txt; printf 'deep' > src/sub/deep.txt; {command}; rm -rf src"
    ));
}

#[tokio::test(flavor = "multi_thread")]
async fn compressed_tars_extract_into_a_new_folder() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let (_connection, fs, root, _dir) = scratch(&sshd).await;
    let cases = [
        ("a.tar.bz2", "tar -cf - -C src . | bzip2 > a.tar.bz2", "a"),
        ("b.tbz2", "tar -cf - -C src . | bzip2 > b.tbz2", "b"),
        ("c.tar.xz", "tar -cf - -C src . | xz > c.tar.xz", "c"),
        ("d.txz", "tar -cf - -C src . | xz > d.txz", "d"),
        ("e.tar.zst", "tar -cf - -C src . | zstd -q > e.tar.zst", "e"),
        ("f.tzst", "tar -cf - -C src . | zstd -q > f.tzst", "f"),
        ("g.tgz", "tar -cf - -C src . | gzip > g.tgz", "g"),
    ];
    for (archive, command, folder) in cases {
        make(&sshd, &root, command);
        fs.extract_archive(&root, archive).await.unwrap();
        let folder = files::join(&root, folder);
        assert_eq!(
            fs.read_file(&files::join(&folder, "top.txt"))
                .await
                .unwrap(),
            b"top",
            "{archive}"
        );
        assert_eq!(
            fs.read_file(&files::join(&folder, "sub/deep.txt"))
                .await
                .unwrap(),
            b"deep",
            "{archive}"
        );
        // Extracting again never writes into the folder now there.
        fs.write_file(&files::join(&folder, "top.txt"), b"mine")
            .await
            .unwrap();
        assert_eq!(
            fs.extract_archive(&root, archive).await,
            Err(FsError::AlreadyExists(folder.clone()))
        );
        assert_eq!(
            fs.read_file(&files::join(&folder, "top.txt"))
                .await
                .unwrap(),
            b"mine"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn single_compressed_files_decompress_beside_and_never_replace() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let (_connection, fs, root, _dir) = scratch(&sshd).await;
    sshd.run_as_tester(&format!(
        "set -e; cd '{root}'; for t in bzip2 xz zstd gzip; do printf \"$t data\" > \"log-$t\"; done; \
         bzip2 log-bzip2; xz log-xz; zstd -q --rm log-zstd; gzip log-gzip"
    ));
    for (archive, output, tool) in [
        ("log-bzip2.bz2", "log-bzip2", "bzip2"),
        ("log-xz.xz", "log-xz", "xz"),
        ("log-zstd.zst", "log-zstd", "zstd"),
        ("log-gzip.gz", "log-gzip", "gzip"),
    ] {
        fs.extract_archive(&root, archive).await.unwrap();
        let output = files::join(&root, output);
        assert_eq!(fs.lstat(&output).await.unwrap().kind, FileKind::File);
        assert_eq!(
            fs.read_file(&output).await.unwrap(),
            format!("{tool} data").as_bytes()
        );

        fs.write_file(&output, b"mine").await.unwrap();
        assert_eq!(
            fs.extract_archive(&root, archive).await,
            Err(FsError::AlreadyExists(output.clone()))
        );
        assert_eq!(fs.read_file(&output).await.unwrap(), b"mine");
    }
    // Nothing else (no staging folder) is left behind.
    assert_eq!(
        names(&fs.list_dir(&root).await.unwrap()),
        [
            "log-bzip2",
            "log-bzip2.bz2",
            "log-gzip",
            "log-gzip.gz",
            "log-xz",
            "log-xz.xz",
            "log-zstd",
            "log-zstd.zst"
        ]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_corrupt_compressed_tar_is_reported_incomplete() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let (_connection, fs, root, _dir) = scratch(&sshd).await;
    fs.write_file(&files::join(&root, "broken.tar.xz"), b"not xz at all")
        .await
        .unwrap();
    assert!(matches!(
        fs.extract_archive(&root, "broken.tar.xz").await,
        Err(FsError::ArchiveIncomplete { path, .. }) if path == files::join(&root, "broken")
    ));

    fs.write_file(&files::join(&root, "damaged.zst"), b"not zstd at all")
        .await
        .unwrap();
    assert!(matches!(
        fs.extract_archive(&root, "damaged.zst").await,
        Err(FsError::ArchiveFailed(_))
    ));
    // No half-written file and no staging folder stay behind.
    assert_eq!(
        names(&fs.list_dir(&root).await.unwrap()),
        ["broken", "broken.tar.xz", "damaged.zst"]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn compressing_to_another_format_is_refused() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let (_connection, fs, root, _dir) = scratch(&sshd).await;
    fs.write_file(&files::join(&root, "a"), b"a").await.unwrap();
    assert_eq!(
        fs.compress(&root, &["a".into()], "a.7z").await,
        Err(FsError::ArchiveUnsupported("a.7z".into()))
    );
}
