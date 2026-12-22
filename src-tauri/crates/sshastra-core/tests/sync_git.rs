//! The git Sync target (ADR 0003, "Sync targets") against local bare
//! repositories: the system `git` fetches the branch into a bare mirror,
//! commits the one sync file on top of the commit it read and pushes without
//! force, so a computer that lost a race gets a conflict.
//!
//! Every `git` here, the target's and the test's own, runs in a sandbox: a
//! throwaway `HOME` and global config, no system config, so the developer's
//! git config, credential helpers and `~/.ssh` are never read or touched.

use std::collections::{BTreeSet, HashMap};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use sshastra_core::hosts::{HostAuth, HostDraft, HostStore};
use sshastra_core::settings::SettingsStore;
use sshastra_core::snippets::SnippetStore;
use sshastra_core::ssh::BoxFuture;
use sshastra_core::sync::round::{self, Generations, Keys, LocalData};
use sshastra_core::sync::state::SyncState;
use sshastra_core::sync::target::{
    GitTarget, Revision, SyncTarget, SyncTargetError, Versioned, SYNC_FILE_NAME,
};
use sshastra_core::sync::{Portability, Snapshot, Stamp, SyncDocument, SyncError};
use tempfile::TempDir;
use tokio::sync::Notify;

/// What the user's global git config holds before any test runs; it must
/// hold the same afterwards.
const GLOBAL_CONFIG: &str = "[user]\n\tname = Someone Else\n\temail = someone@example.invalid\n";

/// A throwaway home for git: the target's runs and the test's own see only it.
struct Sandbox {
    dir: TempDir,
}

impl Sandbox {
    /// `None` when this computer has no `git`.
    fn new() -> Option<Self> {
        let dir = TempDir::new().unwrap();
        std::fs::create_dir(dir.path().join("home")).unwrap();
        std::fs::write(dir.path().join("home/.gitconfig"), GLOBAL_CONFIG).unwrap();
        let sandbox = Self { dir };
        let found = sandbox.git_command().arg("--version").output();
        match found {
            Ok(output) if output.status.success() => Some(sandbox),
            _ => {
                eprintln!("skipped: no git on this computer");
                None
            }
        }
    }

    fn home(&self) -> PathBuf {
        self.dir.path().join("home")
    }

    fn env(&self) -> Vec<(OsString, OsString)> {
        let home = self.home();
        vec![
            ("HOME".into(), home.clone().into()),
            ("XDG_CONFIG_HOME".into(), home.join(".config").into()),
            ("GIT_CONFIG_GLOBAL".into(), home.join(".gitconfig").into()),
            ("GIT_CONFIG_NOSYSTEM".into(), "1".into()),
        ]
    }

    fn git_command(&self) -> Command {
        let mut command = Command::new("git");
        command.envs(self.env());
        command
    }

    /// Runs the test's own `git` and returns its standard output.
    fn git(&self, args: &[&str]) -> String {
        let output = self.git_command().args(args).output().unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    }

    /// A new, empty bare repository: the Sync target.
    fn bare_repository(&self, name: &str) -> PathBuf {
        let path = self.dir.path().join(name);
        self.git(&["init", "--bare", "--quiet", path.to_str().unwrap()]);
        path
    }

    /// The target for `repository`'s `branch`, with its own mirror (one per
    /// computer), running `git` in the sandbox.
    fn target(&self, repository: &Path, branch: &str, mirror: &str) -> GitTarget {
        let mut target = GitTarget::new(
            repository.to_str().unwrap(),
            branch,
            self.dir.path().join("mirrors").join(mirror),
        )
        .unwrap();
        for (key, value) in self.env() {
            target = target.with_env(key, value);
        }
        target
    }
}

#[tokio::test]
async fn an_empty_repository_holds_no_sync_file_and_a_stale_write_is_a_conflict() {
    let Some(sandbox) = Sandbox::new() else {
        return;
    };
    let repository = sandbox.bare_repository("target.git");
    let one = sandbox.target(&repository, "main", "one");
    let two = sandbox.target(&repository, "main", "two");
    assert!(one.read().await.unwrap().is_none());

    let written = one.write(b"first", None).await.unwrap();
    let first = two.read().await.unwrap().unwrap();
    assert_eq!(first.bytes, b"first");
    assert_eq!(first.revision, written);
    assert!(first.others.is_empty());
    two.write(b"second", Some(&first.revision)).await.unwrap();

    assert!(matches!(
        one.write(b"stale", Some(&first.revision)).await,
        Err(SyncTargetError::Conflict)
    ));
    assert!(matches!(
        one.write(b"stale", None).await,
        Err(SyncTargetError::Conflict)
    ));
    let read = one.read().await.unwrap().unwrap();
    assert_eq!(read.bytes, b"second");
    one.write(b"third", Some(&read.revision)).await.unwrap();
    assert_eq!(two.read().await.unwrap().unwrap().bytes, b"third");
}

#[tokio::test]
async fn other_files_on_the_branch_are_kept_and_commits_are_the_apps_own() {
    let Some(sandbox) = Sandbox::new() else {
        return;
    };
    let repository = sandbox.bare_repository("shared.git");
    // The branch already holds the user's own files.
    let work = sandbox.dir.path().join("work");
    sandbox.git(&["init", "--quiet", "-b", "sync", work.to_str().unwrap()]);
    std::fs::write(work.join("README.md"), "my notes\n").unwrap();
    std::fs::create_dir(work.join("docs")).unwrap();
    std::fs::write(work.join("docs/a.txt"), "a\n").unwrap();
    let in_work = |args: &[&str]| {
        let mut all = vec!["-C", work.to_str().unwrap()];
        all.extend_from_slice(args);
        sandbox.git(&all)
    };
    in_work(&["add", "."]);
    in_work(&["commit", "--quiet", "-m", "mine"]);
    in_work(&["push", "--quiet", repository.to_str().unwrap(), "sync"]);

    let target = sandbox.target(&repository, "sync", "one");
    assert!(target.read().await.unwrap().is_none());
    let first = target.write(b"first", None).await.unwrap();
    target.write(b"second", Some(&first)).await.unwrap();

    let at = |args: &[&str]| {
        let mut all = vec!["--git-dir", repository.to_str().unwrap()];
        all.extend_from_slice(args);
        sandbox.git(&all)
    };
    assert_eq!(
        at(&["ls-tree", "-r", "--name-only", "sync"]),
        "README.md\ndocs/a.txt\nsshastra-sync.sshastra-backup\n"
    );
    assert_eq!(at(&["show", "sync:README.md"]), "my notes\n");
    assert_eq!(
        at(&["show", "sync:sshastra-sync.sshastra-backup"]),
        "second"
    );
    assert_eq!(
        at(&["log", "--format=%an <%ae>|%cn <%ce>|%s", "sync"]),
        "SSH Astra <sync@sshastra.invalid>|SSH Astra <sync@sshastra.invalid>|SSH Astra sync\n\
         SSH Astra <sync@sshastra.invalid>|SSH Astra <sync@sshastra.invalid>|SSH Astra sync\n\
         Someone Else <someone@example.invalid>|Someone Else <someone@example.invalid>|mine\n"
    );
}

#[tokio::test]
async fn a_missing_repository_is_not_found() {
    let Some(sandbox) = Sandbox::new() else {
        return;
    };
    let gone = sandbox.dir.path().join("gone.git");
    let target = sandbox.target(&gone, "main", "one");
    assert!(matches!(
        target.read().await,
        Err(SyncTargetError::NotFound)
    ));
    assert!(matches!(
        target.write(b"x", None).await,
        Err(SyncTargetError::NotFound)
    ));
}

// Windows also finds programs in its system folders, so an empty PATH does
// not hide git there.
#[cfg(unix)]
#[tokio::test]
async fn without_git_the_target_is_unavailable() {
    let Some(sandbox) = Sandbox::new() else {
        return;
    };
    assert!(sshastra_core::sync::target::git_available().await);
    let repository = sandbox.bare_repository("target.git");
    let empty = sandbox.dir.path().join("no-programs");
    std::fs::create_dir(&empty).unwrap();
    let target = sandbox
        .target(&repository, "main", "one")
        .with_env("PATH", &empty);
    assert!(matches!(
        target.read().await,
        Err(SyncTargetError::Unavailable(_))
    ));
}

const PASSPHRASE: &str = "a long enough passphrase";

fn draft(name: &str) -> HostDraft {
    HostDraft {
        name: name.into(),
        tags: Vec::new(),
        icon: None,
        color: None,
        address: "10.0.0.5".into(),
        port: 22,
        user: "deploy".into(),
        auth: HostAuth::Auto,
        jump_host: None,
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
        durable_terminal: false,
        in_terminal_downloads: Default::default(),
        notes: String::new(),
        elevated_files: false,
        port_knock: None,
        terminal: Default::default(),
    }
}

/// One computer's stores, applied the way the app applies a round.
struct Stores {
    hosts: Mutex<HostStore>,
    snippets: Mutex<SnippetStore>,
    settings: Mutex<SettingsStore>,
}

impl LocalData for Stores {
    fn snapshot(&self, stamp: &Stamp) -> Result<(SyncDocument, Generations), SyncError> {
        let hosts = self.hosts.lock().unwrap();
        let snippets = self.snippets.lock().unwrap();
        let settings = self.settings.lock().unwrap();
        let document = SyncDocument::build(
            Snapshot {
                groups: hosts.groups(),
                hosts: hosts.list(),
                snippets: snippets.list(),
                settings: settings.sections(),
            },
            stamp,
        );
        let generations = Generations {
            hosts: hosts.generation(),
            snippets: snippets.generation(),
            settings: settings.generation(),
        };
        Ok((document, generations))
    }

    fn apply(&self, document: &SyncDocument, since: &Generations) -> Result<bool, SyncError> {
        let data = document.data()?;
        let mut hosts = self.hosts.lock().unwrap();
        let mut snippets = self.snippets.lock().unwrap();
        let mut settings = self.settings.lock().unwrap();
        if hosts.generation() != since.hosts
            || snippets.generation() != since.snippets
            || settings.generation() != since.settings
        {
            return Ok(false);
        }
        hosts.replace_synced(data.groups, data.hosts).unwrap();
        snippets.replace_synced(data.snippets).unwrap();
        let sections = Portability::table().sections_to_write(
            settings.sections(),
            &data.settings,
            &data.triggers,
        );
        for (section, value) in sections {
            settings.set(&section, value).unwrap();
        }
        Ok(true)
    }
}

/// A computer whose `sync` section names the repository, as the app keeps
/// it, with its own mirror.
struct Computer<'a> {
    name: &'static str,
    sandbox: &'a Sandbox,
    dir: TempDir,
    stores: Stores,
    keys: Keys,
    clock: u64,
}

impl<'a> Computer<'a> {
    fn new(name: &'static str, sandbox: &'a Sandbox, repository: &Path) -> Self {
        let dir = TempDir::new().unwrap();
        let open = |file: &str| dir.path().join(file);
        let mut settings = SettingsStore::open(open("settings.json")).unwrap();
        settings
            .set(
                "sync",
                serde_json::json!({
                    "enabled": true,
                    "target": { "kind": "git", "url": repository, "branch": "main" },
                }),
            )
            .unwrap();
        Self {
            stores: Stores {
                hosts: Mutex::new(HostStore::open(open("hosts.json")).unwrap()),
                snippets: Mutex::new(SnippetStore::open(open("snippets.json")).unwrap()),
                settings: Mutex::new(settings),
            },
            name,
            sandbox,
            dir,
            keys: Keys::new(PASSPHRASE),
            clock: 1_764_300_000_000,
        }
    }

    /// The target as the app opens it: URL and branch from the `sync`
    /// section, the mirror in this computer's config directory.
    fn target(&self) -> GitTarget {
        let settings = self.stores.settings.lock().unwrap();
        let target = &settings.sections()["sync"]["target"];
        let mut git = GitTarget::new(
            target["url"].as_str().unwrap(),
            target["branch"].as_str().unwrap(),
            self.dir.path().join("sync/git"),
        )
        .unwrap();
        for (key, value) in self.sandbox.env() {
            git = git.with_env(key, value);
        }
        git
    }

    async fn sync_with(&mut self, target: &dyn SyncTarget) {
        self.clock += 60_000;
        let stamp = Stamp {
            at: self.clock,
            by: self.name.into(),
        };
        let path = self.dir.path().join("sync-state.json");
        let mut state = SyncState::load(&path).unwrap();
        let result = round::run(
            target,
            &self.stores,
            &mut state,
            &mut self.keys,
            &HashMap::new(),
            &stamp,
        )
        .await;
        state.save(&path).unwrap();
        result.unwrap();
    }

    async fn sync(&mut self) {
        let target = self.target();
        self.sync_with(&target).await;
    }

    fn add_host(&self, name: &str) {
        self.stores
            .hosts
            .lock()
            .unwrap()
            .upsert(None, draft(name))
            .unwrap();
    }

    fn host_names(&self) -> BTreeSet<String> {
        let hosts = self.stores.hosts.lock().unwrap();
        hosts.list().iter().map(|host| host.name.clone()).collect()
    }
}

fn names(list: &[&str]) -> BTreeSet<String> {
    list.iter().map(|name| (*name).to_owned()).collect()
}

/// Every file under `dir`, with its bytes.
fn files_under(dir: &Path) -> Vec<(PathBuf, Vec<u8>)> {
    let mut files = Vec::new();
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            files.extend(files_under(&path));
        } else {
            files.push((path.clone(), std::fs::read(&path).unwrap()));
        }
    }
    files.sort();
    files
}

#[tokio::test]
async fn two_computers_sync_through_a_git_repository_that_holds_only_ciphertext() {
    let Some(sandbox) = Sandbox::new() else {
        return;
    };
    let repository = sandbox.bare_repository("target.git");
    let home_before = files_under(&sandbox.home());
    let mut studio = Computer::new("Studio", &sandbox, &repository);
    let mut laptop = Computer::new("Laptop", &sandbox, &repository);

    studio.add_host("web-frontend");
    studio.sync().await;
    laptop.add_host("db-primary");
    laptop.sync().await;
    studio.sync().await;

    let both = names(&["web-frontend", "db-primary"]);
    assert_eq!(studio.host_names(), both);
    assert_eq!(laptop.host_names(), both);

    // Every commit holds only the sync file, and no object in the
    // repository holds a Host's name, address, user or the passphrase.
    let at = |args: &[&str]| {
        let mut all = vec!["--git-dir", repository.to_str().unwrap()];
        all.extend_from_slice(args);
        sandbox.git(&all)
    };
    let commits = at(&["rev-list", "--all"]);
    // The studio's last round found nothing new, so it wrote nothing.
    assert_eq!(commits.lines().count(), 2);
    for commit in commits.lines() {
        assert_eq!(
            at(&["ls-tree", "-r", "--name-only", commit]),
            format!("{SYNC_FILE_NAME}\n")
        );
    }
    for line in at(&["rev-list", "--objects", "--all"]).lines() {
        let object = line.split(' ').next().unwrap();
        let output = sandbox
            .git_command()
            .args([
                "--git-dir",
                repository.to_str().unwrap(),
                "cat-file",
                "-p",
                object,
            ])
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&output.stdout);
        for secret in [
            "web-frontend",
            "db-primary",
            "10.0.0.5",
            "deploy",
            PASSPHRASE,
        ] {
            assert!(!text.contains(secret), "{secret} in {object}");
        }
    }

    // The user's global git config and home are as they were.
    assert_eq!(files_under(&sandbox.home()), home_before);
    assert_eq!(
        std::fs::read_to_string(sandbox.home().join(".gitconfig")).unwrap(),
        GLOBAL_CONFIG
    );
}

/// Holds this computer's first push until another computer's round has
/// pushed, and counts the conflicts the repository answered.
struct LosesTheRace {
    inner: GitTarget,
    other_wrote: Notify,
    first_write: AtomicUsize,
    conflicts: AtomicUsize,
}

impl SyncTarget for LosesTheRace {
    fn read(&self) -> BoxFuture<'_, Result<Option<Versioned>, SyncTargetError>> {
        self.inner.read()
    }

    fn write<'a>(
        &'a self,
        bytes: &'a [u8],
        expected: Option<&'a Revision>,
    ) -> BoxFuture<'a, Result<Revision, SyncTargetError>> {
        Box::pin(async move {
            if self.first_write.fetch_add(1, Ordering::SeqCst) == 0 {
                self.other_wrote.notified().await;
            }
            let result = self.inner.write(bytes, expected).await;
            if matches!(result, Err(SyncTargetError::Conflict)) {
                self.conflicts.fetch_add(1, Ordering::SeqCst);
            }
            result
        })
    }
}

#[tokio::test]
async fn a_rejected_push_fetches_merges_and_pushes_again() {
    let Some(sandbox) = Sandbox::new() else {
        return;
    };
    let repository = sandbox.bare_repository("target.git");
    let mut studio = Computer::new("Studio", &sandbox, &repository);
    let mut laptop = Computer::new("Laptop", &sandbox, &repository);
    studio.add_host("web");
    studio.sync().await;
    laptop.sync().await;

    // Both change something and sync at once; the laptop's push waits until
    // the studio's round has pushed, so the repository rejects it.
    studio.add_host("studio-only");
    laptop.add_host("laptop-only");
    let racing = LosesTheRace {
        inner: laptop.target(),
        other_wrote: Notify::new(),
        first_write: AtomicUsize::new(0),
        conflicts: AtomicUsize::new(0),
    };
    let studio_round = async {
        studio.sync().await;
        racing.other_wrote.notify_one();
    };
    tokio::join!(studio_round, laptop.sync_with(&racing));

    assert_eq!(racing.conflicts.load(Ordering::SeqCst), 1);
    studio.sync().await;
    let all = names(&["web", "studio-only", "laptop-only"]);
    assert_eq!(laptop.host_names(), all);
    assert_eq!(studio.host_names(), all);
    // History only moves forward: the rejected commit never reached it.
    let log = sandbox.git(&[
        "--git-dir",
        repository.to_str().unwrap(),
        "rev-list",
        "--count",
        "main",
    ]);
    assert_eq!(log.trim(), "3");
}
