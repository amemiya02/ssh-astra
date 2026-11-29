//! The git target: the sync file on a branch of a repository the user names
//! by URL, through the system `git`. The branch is fetched into a bare mirror
//! on this computer; a write commits the file on top of the commit it read
//! (other files in the tree kept as they are) and pushes without force, so a
//! push the repository rejects because another computer pushed meanwhile is a
//! conflict. The revision is the commit id.
//!
//! Authentication is whatever the user's git already does (SSH keys,
//! credential helpers); nothing here stores a credential or writes any git
//! config. `git` never asks on a terminal (`GIT_TERMINAL_PROMPT=0`, and on
//! Unix it runs without a controlling terminal) and each run gives up after
//! [`TIMEOUT`].

use std::ffi::OsString;
use std::io;
use std::path::PathBuf;
use std::process::{Output, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use super::{Revision, SyncTarget, SyncTargetError, Versioned, SYNC_FILE_NAME};
use crate::ssh::BoxFuture;
use crate::sync::container::MAX_FILE_SIZE;

/// Every `git` run gives up after this long.
const TIMEOUT: Duration = Duration::from_secs(60);
/// The branch a target uses when none is named.
pub const DEFAULT_BRANCH: &str = "main";
/// Who the sync commits are by, and what they say.
const AUTHOR_NAME: &str = "SSH Astra";
const AUTHOR_EMAIL: &str = "sync@sshastra.invalid";
const MESSAGE: &str = "SSH Astra sync";

/// Variables that would point `git` at another repository than the mirror.
const REPOSITORY_VARIABLES: [&str; 8] = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
    "GIT_COMMON_DIR",
    "GIT_CEILING_DIRECTORIES",
];

pub struct GitTarget {
    url: String,
    branch: String,
    /// The bare mirror the branch is fetched into.
    mirror: PathBuf,
    env: Vec<(OsString, OsString)>,
    /// The branch's commit at the last read that found no sync file there
    /// (`None`: no branch either). A first write commits on top of it.
    absent_at: Mutex<Option<String>>,
}

impl GitTarget {
    /// A target for `branch` (blank: [`DEFAULT_BRANCH`]) of the repository at
    /// `url`, fetched into the bare mirror `mirror` (made on first use).
    pub fn new(
        url: &str,
        branch: &str,
        mirror: impl Into<PathBuf>,
    ) -> Result<Self, SyncTargetError> {
        let url = url.trim();
        if url.is_empty() || url.starts_with('-') || url.chars().any(char::is_control) {
            return Err(SyncTargetError::Unreachable(
                "not a git repository URL".into(),
            ));
        }
        let branch = match branch.trim() {
            "" => DEFAULT_BRANCH,
            branch => branch,
        };
        if !is_branch_name(branch) {
            return Err(SyncTargetError::Unreachable(format!(
                "{branch:?} is not a branch name"
            )));
        }
        Ok(Self {
            url: url.to_owned(),
            branch: branch.to_owned(),
            mirror: mirror.into(),
            env: Vec::new(),
            absent_at: Mutex::new(None),
        })
    }

    /// Sets an environment variable for every `git` this target runs (tests
    /// give it a throwaway `HOME` and global config).
    pub fn with_env(mut self, key: impl Into<OsString>, value: impl Into<OsString>) -> Self {
        self.env.push((key.into(), value.into()));
        self
    }

    fn remote_ref(&self) -> String {
        format!("refs/remotes/target/{}", self.branch)
    }

    /// `git` on the mirror with `args`, `input` on its standard input.
    async fn git(&self, args: &[&str], input: Option<&[u8]>) -> Result<Output, SyncTargetError> {
        let mut git_dir = OsString::from("--git-dir=");
        git_dir.push(&self.mirror);
        let mut hooks = OsString::from("core.hooksPath=");
        hooks.push(self.mirror.join("hooks"));
        let mut command = git_command(&self.env);
        // No hook of the user's runs on the mirror.
        command.arg(git_dir).arg("-c").arg(hooks).args(args);
        run(command, input).await
    }

    /// `git` on the mirror, failing unless it succeeds; its standard output.
    async fn git_ok(
        &self,
        args: &[&str],
        input: Option<&[u8]>,
    ) -> Result<Vec<u8>, SyncTargetError> {
        let output = self.git(args, input).await?;
        if output.status.success() {
            Ok(output.stdout)
        } else {
            Err(failure(&output))
        }
    }

    async fn ensure_mirror(&self) -> Result<(), SyncTargetError> {
        if self.mirror.join("HEAD").is_file() {
            return Ok(());
        }
        tokio::fs::create_dir_all(&self.mirror).await?;
        let mut command = git_command(&self.env);
        // No template: nothing (no sample hooks) but the repository itself.
        command
            .args(["init", "--bare", "--quiet", "--template="])
            .arg(&self.mirror);
        let output = run(command, None).await?;
        if output.status.success() {
            Ok(())
        } else {
            Err(failure(&output))
        }
    }

    /// Fetches the branch; its commit, or `None` when it does not exist.
    async fn fetch(&self) -> Result<Option<String>, SyncTargetError> {
        self.ensure_mirror().await?;
        let refspec = format!("+refs/heads/{}:{}", self.branch, self.remote_ref());
        let output = self
            .git(
                &["fetch", "--no-tags", "--quiet", &self.url, &refspec],
                None,
            )
            .await?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            if stderr.contains("couldn't find remote ref") {
                return Ok(None);
            }
            return Err(failure(&output));
        }
        let commit = format!("{}^{{commit}}", self.remote_ref());
        let id = self
            .git_ok(&["rev-parse", "--verify", &commit], None)
            .await?;
        Ok(Some(text(&id).trim().to_owned()))
    }

    /// The sync file's blob id and size in `commit`'s tree, if it is there.
    async fn sync_blob(&self, commit: &str) -> Result<Option<(String, usize)>, SyncTargetError> {
        let listing = self
            .git_ok(&["ls-tree", "-l", "-z", commit, "--", SYNC_FILE_NAME], None)
            .await?;
        for record in listing.split(|byte| *byte == 0) {
            let record = text(record);
            let Some((info, name)) = record.split_once('\t') else {
                continue;
            };
            let fields: Vec<&str> = info.split_whitespace().collect();
            if name != SYNC_FILE_NAME || fields.len() != 4 || fields[1] != "blob" {
                continue;
            }
            let size = fields[3].parse().map_err(|_| {
                SyncTargetError::Io(io::Error::other("git listed the sync file without a size"))
            })?;
            return Ok(Some((fields[2].to_owned(), size)));
        }
        Ok(None)
    }

    async fn read_file(&self) -> Result<Option<Versioned>, SyncTargetError> {
        let commit = self.fetch().await?;
        let blob = match &commit {
            Some(commit) => self.sync_blob(commit).await?,
            None => None,
        };
        let (Some(commit), Some((blob, size))) = (commit.clone(), blob) else {
            *self.absent_at.lock().unwrap_or_else(|p| p.into_inner()) = commit;
            return Ok(None);
        };
        *self.absent_at.lock().unwrap_or_else(|p| p.into_inner()) = None;
        if size > MAX_FILE_SIZE {
            return Err(SyncTargetError::Io(io::Error::other(
                "the sync file is larger than 16 MiB",
            )));
        }
        let bytes = self.git_ok(&["cat-file", "blob", &blob], None).await?;
        Ok(Some(Versioned {
            bytes,
            revision: Revision(commit),
            others: Vec::new(),
        }))
    }

    /// The parent's top-level tree with the sync file's entry set to `blob`.
    async fn tree_with(&self, parent: Option<&str>, blob: &str) -> Result<String, SyncTargetError> {
        let mut entries = Vec::new();
        if let Some(parent) = parent {
            let listing = self.git_ok(&["ls-tree", "-z", parent], None).await?;
            for record in listing.split(|byte| *byte == 0) {
                let name = record
                    .iter()
                    .position(|byte| *byte == b'\t')
                    .map(|tab| &record[tab + 1..]);
                if record.is_empty() || name == Some(SYNC_FILE_NAME.as_bytes()) {
                    continue;
                }
                entries.extend_from_slice(record);
                entries.push(0);
            }
        }
        entries.extend_from_slice(format!("100644 blob {blob}\t{SYNC_FILE_NAME}\0").as_bytes());
        let tree = self.git_ok(&["mktree", "-z"], Some(&entries)).await?;
        Ok(text(&tree).trim().to_owned())
    }

    async fn write_file(
        &self,
        bytes: &[u8],
        expected: Option<&Revision>,
    ) -> Result<Revision, SyncTargetError> {
        self.ensure_mirror().await?;
        let parent = match expected {
            Some(revision) => Some(revision.0.clone()),
            None => self
                .absent_at
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .clone(),
        };
        let blob = self
            .git_ok(
                &["hash-object", "-w", "--no-filters", "--stdin"],
                Some(bytes),
            )
            .await?;
        let tree = self
            .tree_with(parent.as_deref(), text(&blob).trim())
            .await?;
        let mut args: Vec<&str> = vec!["commit-tree", "--no-gpg-sign", "-m", MESSAGE];
        if let Some(parent) = &parent {
            args.extend(["-p", parent.as_str()]);
        }
        args.push(&tree);
        let commit = self.git_ok(&args, None).await?;
        let commit = text(&commit).trim().to_owned();
        let refspec = format!("{commit}:refs/heads/{}", self.branch);
        let output = self
            .git(
                &["push", "--porcelain", "--quiet", &self.url, &refspec],
                None,
            )
            .await?;
        if output.status.success() {
            return Ok(Revision(commit));
        }
        Err(push_failure(&output))
    }
}

impl SyncTarget for GitTarget {
    fn read(&self) -> BoxFuture<'_, Result<Option<Versioned>, SyncTargetError>> {
        Box::pin(self.read_file())
    }

    fn write<'a>(
        &'a self,
        bytes: &'a [u8],
        expected: Option<&'a Revision>,
    ) -> BoxFuture<'a, Result<Revision, SyncTargetError>> {
        Box::pin(self.write_file(bytes, expected))
    }
}

/// Whether this computer can run `git` (`git --version` succeeds).
pub async fn git_available() -> bool {
    let mut command = git_command(&[]);
    command.arg("--version");
    matches!(run(command, None).await, Ok(output) if output.status.success())
}

/// `git` with the environment every run gets: no prompts, English messages
/// (failures are told apart by them), the sync commits' author, and no
/// variable pointing at another repository.
fn git_command(env: &[(OsString, OsString)]) -> Command {
    let mut command = Command::new("git");
    for variable in REPOSITORY_VARIABLES {
        command.env_remove(variable);
    }
    command
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .env("GIT_AUTHOR_NAME", AUTHOR_NAME)
        .env("GIT_AUTHOR_EMAIL", AUTHOR_EMAIL)
        .env("GIT_COMMITTER_NAME", AUTHOR_NAME)
        .env("GIT_COMMITTER_EMAIL", AUTHOR_EMAIL)
        .envs(env.iter().map(|(key, value)| (key, value)))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    {
        // A session of its own has no controlling terminal, so `ssh` cannot
        // ask there either (a host key or passphrase question fails instead).
        // SAFETY: `setsid` is async-signal-safe and touches no memory.
        unsafe {
            command.pre_exec(|| {
                rustix::process::setsid()
                    .map(|_| ())
                    .map_err(io::Error::from)
            });
        }
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

async fn run(mut command: Command, input: Option<&[u8]>) -> Result<Output, SyncTargetError> {
    if input.is_some() {
        command.stdin(Stdio::piped());
    }
    let work = async {
        let mut child = command.spawn().map_err(|error| match error.kind() {
            io::ErrorKind::NotFound => {
                SyncTargetError::Unavailable("git is not installed on this computer".into())
            }
            _ => SyncTargetError::Io(error),
        })?;
        let stdin = child.stdin.take();
        let feed = async {
            if let (Some(mut stdin), Some(input)) = (stdin, input) {
                stdin.write_all(input).await?;
                stdin.shutdown().await?;
            }
            Ok::<_, io::Error>(())
        };
        let (fed, output) = tokio::join!(feed, child.wait_with_output());
        let output = output?;
        // A `git` that stopped reading early reports why itself.
        if let Err(error) = fed {
            if output.status.success() {
                return Err(SyncTargetError::Io(error));
            }
        }
        Ok(output)
    };
    tokio::time::timeout(TIMEOUT, work)
        .await
        .map_err(|_| SyncTargetError::Unreachable("git did not finish within 60 s".into()))?
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// What a failed push means: rejected because the branch moved on is a
/// conflict; anything else as any other failure.
fn push_failure(output: &Output) -> SyncTargetError {
    let stdout = text(&output.stdout);
    for line in stdout.lines().filter(|line| line.starts_with('!')) {
        if line.contains("[remote rejected]") {
            return SyncTargetError::Unauthorized;
        }
        if line.contains("[rejected]") {
            return SyncTargetError::Conflict;
        }
    }
    failure(output)
}

/// A failed `git` run as a target error, told apart by its (English) message.
fn failure(output: &Output) -> SyncTargetError {
    let message = text(&output.stderr);
    classify(message.trim())
}

fn classify(message: &str) -> SyncTargetError {
    let lower = message.to_lowercase();
    let has = |needles: &[&str]| needles.iter().any(|needle| lower.contains(needle));
    if has(&[
        "certificate",
        "ssl peer",
        "host key verification failed",
        "remote host identification has changed",
    ]) {
        SyncTargetError::Certificate
    } else if has(&[
        "permission denied",
        "authentication failed",
        "could not read username",
        "could not read password",
        "terminal prompts disabled",
        "access denied",
        "error: 403",
    ]) {
        SyncTargetError::Unauthorized
    } else if has(&[
        "does not appear to be a git repository",
        "repository not found",
        "not found",
        "no such file or directory",
    ]) {
        SyncTargetError::NotFound
    } else if has(&[
        "could not resolve",
        "connection refused",
        "connection timed out",
        "timed out",
        "unable to access",
        "network is unreachable",
        "could not read from remote repository",
        "connection closed",
    ]) {
        SyncTargetError::Unreachable(message.to_owned())
    } else {
        SyncTargetError::Io(io::Error::other(if message.is_empty() {
            "git failed".to_owned()
        } else {
            message.to_owned()
        }))
    }
}

/// Whether `name` is a branch name `git` takes as given (a conservative
/// subset of `git check-ref-format --branch`).
fn is_branch_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with(['-', '/', '.'])
        && !name.ends_with(['/', '.'])
        && !name.ends_with(".lock")
        && !name.contains("..")
        && !name.contains("//")
        && !name.contains("@{")
        && !name.contains("/.")
        && name != "@"
        && !name
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || "~^:?*[\\".contains(c))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn branch_names_git_would_refuse_are_refused() {
        for name in ["main", "sync/laptop", "release-1.2", "用户"] {
            assert!(is_branch_name(name), "{name}");
        }
        for name in [
            "-f", "a..b", "a b", "a~1", "a^", "a:b", "x.lock", "a/", "/a", ".a", "a/.b", "@",
            "a@{1}", "a\\b", "a*", "a?", "a[",
        ] {
            assert!(!is_branch_name(name), "{name}");
        }
    }

    #[test]
    fn failures_are_told_apart_by_their_messages() {
        let cases = [
            (
                "fatal: '/tmp/gone.git' does not appear to be a git repository\nfatal: Could not read from remote repository.",
                "notFound",
            ),
            ("ERROR: Repository not found.", "notFound"),
            ("git@example.com: Permission denied (publickey).", "unauthorized"),
            (
                "fatal: could not read Username for 'https://example.com': terminal prompts disabled",
                "unauthorized",
            ),
            ("Host key verification failed.", "certificate"),
            (
                "fatal: unable to access 'https://example.com/r.git/': SSL certificate problem: self-signed certificate",
                "certificate",
            ),
            (
                "ssh: Could not resolve hostname nowhere.invalid: nodename nor servname provided",
                "unreachable",
            ),
            ("fatal: something else entirely", "io"),
        ];
        for (message, kind) in cases {
            assert_eq!(classify(message).kind(), kind, "{message}");
        }
    }

    #[test]
    fn a_blank_branch_is_main_and_urls_that_look_like_options_are_refused() {
        let target = GitTarget::new("git@example.com:me/sync.git", " ", "/tmp/mirror").unwrap();
        assert_eq!(target.branch, DEFAULT_BRANCH);
        assert!(GitTarget::new("--upload-pack=evil", "main", "/tmp/m").is_err());
        assert!(GitTarget::new("  ", "main", "/tmp/m").is_err());
        assert!(GitTarget::new("/srv/sync.git", "a b", "/tmp/m").is_err());
    }
}
