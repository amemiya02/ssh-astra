//! Sync to a Sync target (ADR 0003, "Running sync"): one background task
//! runs rounds at startup, 5 s after the last change to synced data, every
//! 15 minutes and on "Sync now", and reports its status to every Window
//! through `sync_watch`. The passphrase and a WebDAV target's password are
//! kept in the system keychain (or, without one, in memory for the run); the
//! target configuration is the local settings section `sync`; the base is
//! `sync-state.json`.

use sshastra_core::util::MutexExt;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sshastra_core::credentials::CredentialKind;
use sshastra_core::hosts::HostId;
use sshastra_core::sync::backup::{device_name, now_ms};
use sshastra_core::sync::container::MIN_PASSPHRASE_CHARS;
use sshastra_core::sync::restore::{self, RestoreMode, RestorePreview};
use sshastra_core::sync::round::{self, Choice, Generations, Keys, LocalData};
use sshastra_core::sync::state::{SyncState, STATE_FILE};
use sshastra_core::sync::target::{
    git_available, FolderTarget, GitTarget, SyncTarget, SyncTargetError, WebDavTarget,
    DEFAULT_BRANCH,
};
use sshastra_core::sync::{
    Conflict, ConflictReason, ItemKey, ItemKind, Portability, Snapshot, Stamp, Store, SyncDocument,
    SyncError,
};
use sshastra_core::terminal::CommandHistory;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tokio::sync::mpsc;
use zeroize::Zeroizing;

use super::connections::ConnectionsState;
use super::credentials::Vault;
use super::forwards::ForwardsState;
use super::hosts::{forget_deleted_hosts, HostsState};
use super::settings::{apply_saved_section, SettingsState};
use super::snippets::SnippetsState;
use super::transfers::TransfersState;
use super::watch::Watcher;
use crate::error::{CommandError, CommandResult};

/// A round after a change waits this long for the next change.
const CHANGE_DELAY: Duration = Duration::from_secs(5);
/// Rounds also run this often, so other computers' changes show up.
const PERIOD: Duration = Duration::from_secs(15 * 60);

/// Where the sync file lives, each kind opened by [`TargetConfig::open`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TargetConfig {
    Folder {
        path: PathBuf,
    },
    /// A WebDAV collection; its password is in the keychain
    /// (`CredentialKind::SyncTargetPassword`), never here.
    #[serde(rename = "webdav")]
    WebDav {
        url: String,
        username: String,
    },
    /// A branch of a git repository, reached with the user's own `git`
    /// setup (keys, credential helpers); the app keeps no credential for it.
    Git {
        url: String,
        #[serde(default = "default_branch")]
        branch: String,
    },
}

fn default_branch() -> String {
    DEFAULT_BRANCH.to_owned()
}

impl TargetConfig {
    /// `password` is used only by targets that sign in; `git_mirror` is
    /// where a git target keeps its bare mirror.
    fn open(
        &self,
        password: Option<&str>,
        git_mirror: &Path,
    ) -> Result<Box<dyn SyncTarget>, SyncTargetError> {
        Ok(match self {
            Self::Folder { path } => Box::new(FolderTarget::new(path)),
            Self::WebDav { url, username } => Box::new(WebDavTarget::new(url, username, password)?),
            Self::Git { url, branch } => Box::new(GitTarget::new(url, branch, git_mirror)?),
        })
    }

    fn signs_in(&self) -> bool {
        matches!(self, Self::WebDav { .. })
    }
}

/// The local settings section `sync`: this computer's target. Written only
/// by the sync commands.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SyncSettings {
    pub enabled: bool,
    pub target: Option<TargetConfig>,
}

impl SyncSettings {
    pub const SECTION: &'static str = "sync";

    fn active(&self) -> Option<&TargetConfig> {
        self.target.as_ref().filter(|_| self.enabled)
    }
}

#[derive(Debug, Clone, Copy)]
enum Trigger {
    /// Run a round now (startup, "Sync now", a passphrase or an answer).
    Now,
    /// Synced data changed here: run a round once changes pause.
    Changed,
}

#[derive(Default)]
struct TouchShared {
    sender: OnceLock<mpsc::UnboundedSender<Trigger>>,
    /// Set while a round applies its result, whose changes are no news.
    applying: AtomicBool,
}

/// Tells the sync service that synced data changed on this computer. Held
/// by the Host, Snippet and settings states; inert until sync starts.
#[derive(Clone, Default)]
pub struct SyncTouch(Arc<TouchShared>);

impl SyncTouch {
    pub fn touch(&self) {
        if self.0.applying.load(Ordering::Relaxed) {
            return;
        }
        if let Some(sender) = self.0.sender.get() {
            let _ = sender.send(Trigger::Changed);
        }
    }

    fn now(&self) {
        if let Some(sender) = self.0.sender.get() {
            let _ = sender.send(Trigger::Now);
        }
    }
}

/// What the status shows of an open conflict.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictView {
    kind: ItemKind,
    id: String,
    name: String,
    reason: ConflictReason,
    /// When and where each side last changed it; `None` when deleted there.
    local_at: Option<u64>,
    remote_at: Option<u64>,
    remote_by: Option<String>,
}

impl From<&Conflict> for ConflictView {
    fn from(conflict: &Conflict) -> Self {
        let item = conflict.local.as_ref().or(conflict.remote.as_ref());
        Self {
            kind: conflict.key.kind,
            id: conflict.key.id.clone(),
            name: item.map_or_else(|| conflict.key.id.clone(), |item| item.display_name()),
            reason: conflict.reason,
            local_at: conflict.local.as_ref().map(|item| item.modified_at),
            remote_at: conflict.remote.as_ref().map(|item| item.modified_at),
            remote_by: conflict
                .remote
                .as_ref()
                .map(|item| item.modified_by.clone()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SyncPhase {
    Off,
    Idle,
    Syncing,
    Conflicts {
        count: usize,
    },
    /// The passphrase is needed (no keychain, or it was forgotten).
    Locked,
    /// The target's file needs a newer SSH Astra.
    NeedsUpdate,
    Failed {
        kind: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    phase: SyncPhase,
    target: Option<TargetConfig>,
    last_sync: Option<u64>,
    conflicts: Vec<ConflictView>,
    /// Whether the passphrase can be kept in the system keychain.
    keychain: bool,
}

struct Session {
    /// The passphrase's keys; `None` until known for this run.
    keys: Option<Keys>,
    /// Answers to conflicts, used by the next round.
    choices: HashMap<ItemKey, Choice>,
    /// The target's password; `None` until known for this run.
    password: Option<Zeroizing<String>>,
}

pub struct SyncService {
    app: AppHandle,
    state_path: PathBuf,
    /// A git target's bare mirror, `<app config>/sync/git`.
    git_mirror: PathBuf,
    touch: SyncTouch,
    status: Mutex<SyncStatus>,
    watches: Watcher<SyncStatus>,
    session: tokio::sync::Mutex<Session>,
}

impl SyncService {
    /// Starts the service and its background task; `touch` is the handle
    /// the stores already hold.
    pub fn start(app: &AppHandle, config_dir: PathBuf, touch: SyncTouch) -> Arc<Self> {
        let state_path = config_dir.join(STATE_FILE);
        let last_sync = SyncState::load(&state_path)
            .ok()
            .and_then(|state| state.last_sync);
        let service = Arc::new(Self {
            app: app.clone(),
            state_path,
            git_mirror: config_dir.join("sync").join("git"),
            status: Mutex::new(SyncStatus {
                phase: SyncPhase::Off,
                target: None,
                last_sync,
                conflicts: Vec::new(),
                keychain: vault(app).0.can_save(),
            }),
            watches: Watcher::default(),
            session: tokio::sync::Mutex::new(Session {
                keys: None,
                choices: HashMap::new(),
                password: None,
            }),
            touch,
        });
        let (sender, receiver) = mpsc::unbounded_channel();
        if service.touch.0.sender.set(sender).is_err() {
            log::warn!("sync: started twice");
        }
        let task = Arc::clone(&service);
        tauri::async_runtime::spawn(async move { task.run_forever(receiver).await });
        service.touch.now();
        service
    }

    pub(crate) fn unwatch(&self, label: &str) {
        self.watches.unsubscribe(label);
    }

    fn settings(&self) -> SyncSettings {
        self.app
            .state::<SettingsState>()
            .with(|store| Ok(store.section(SyncSettings::SECTION)))
            .unwrap_or_default()
    }

    fn update(&self, change: impl FnOnce(&mut SyncStatus)) {
        let mut status = self.status.lock_or_recover();
        let before = status.clone();
        change(&mut status);
        if *status != before {
            self.watches.send(status.clone());
        }
    }

    async fn run_forever(self: Arc<Self>, mut triggers: mpsc::UnboundedReceiver<Trigger>) {
        let mut due: Option<tokio::time::Instant> = None;
        let mut period = tokio::time::interval(PERIOD);
        period.tick().await;
        loop {
            let wait = async {
                match due {
                    Some(at) => tokio::time::sleep_until(at).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                trigger = triggers.recv() => match trigger {
                    Some(Trigger::Now) => {
                        due = None;
                        self.round().await;
                    }
                    Some(Trigger::Changed) => due = Some(tokio::time::Instant::now() + CHANGE_DELAY),
                    None => return,
                },
                () = wait => {
                    due = None;
                    self.round().await;
                }
                _ = period.tick() => self.round().await,
            }
        }
    }

    /// The saved passphrase's keys, if the passphrase is known.
    async fn keys<'a>(&self, session: &'a mut Session) -> Option<&'a mut Keys> {
        if session.keys.is_none() {
            let vault = Arc::clone(&vault(&self.app).0);
            let saved = tauri::async_runtime::spawn_blocking(move || {
                vault.get(
                    &CredentialKind::sync_owner(),
                    CredentialKind::SyncPassphrase,
                )
            })
            .await
            .ok()
            .and_then(Result::ok)
            .flatten();
            session.keys = saved.map(|passphrase| Keys::new(&passphrase));
        }
        session.keys.as_mut()
    }

    /// The target's saved password, if there is one.
    async fn password<'a>(&self, session: &'a mut Session) -> Option<&'a str> {
        if session.password.is_none() {
            let vault = Arc::clone(&vault(&self.app).0);
            let saved = tauri::async_runtime::spawn_blocking(move || {
                vault.get(
                    &CredentialKind::sync_owner(),
                    CredentialKind::SyncTargetPassword,
                )
            })
            .await
            .ok()
            .and_then(Result::ok)
            .flatten();
            session.password = saved.map(Zeroizing::new);
        }
        session.password.as_deref().map(String::as_str)
    }

    async fn round(&self) {
        let settings = self.settings();
        let Some(config) = settings.active().cloned() else {
            self.update(|status| {
                status.phase = SyncPhase::Off;
                status.target = settings.target.clone();
                status.conflicts.clear();
            });
            return;
        };
        let mut session = self.session.lock().await;
        let choices = session.choices.clone();
        let password = if config.signs_in() {
            self.password(&mut session)
                .await
                .map(|p| Zeroizing::new(p.to_owned()))
        } else {
            None
        };
        let target = match config.open(password.as_deref().map(String::as_str), &self.git_mirror) {
            Ok(target) => target,
            Err(error) => {
                self.update(|status| {
                    status.phase = SyncPhase::Failed {
                        kind: error.kind().to_owned(),
                    };
                    status.target = Some(config.clone());
                });
                return;
            }
        };
        let Some(keys) = self.keys(&mut session).await else {
            self.update(|status| {
                status.phase = SyncPhase::Locked;
                status.target = Some(config.clone());
            });
            return;
        };
        self.update(|status| {
            status.phase = SyncPhase::Syncing;
            status.target = Some(config.clone());
        });
        let mut state = SyncState::load(&self.state_path).unwrap_or_default();
        let local = AppData {
            app: self.app.clone(),
            touch: self.touch.clone(),
        };
        let stamp = Stamp {
            at: now_ms(),
            by: device_name(),
        };
        let result = round::run(&*target, &local, &mut state, keys, &choices, &stamp).await;
        if let Err(error) = state.save(&self.state_path) {
            log::warn!("sync: could not save the sync state: {error}");
        }
        if result.is_ok() {
            session.choices.clear();
        }
        drop(session);
        if let Err(error) = &result {
            log::warn!("sync: round failed: {error}");
        }
        self.update(|status| {
            status.last_sync = state.last_sync;
            status.phase = match &result {
                Ok(report) if report.conflicts.is_empty() => SyncPhase::Idle,
                Ok(report) => SyncPhase::Conflicts {
                    count: report.conflicts.len(),
                },
                Err(SyncError::NeedsUpdate) => SyncPhase::NeedsUpdate,
                Err(error) => SyncPhase::Failed {
                    kind: error.kind().to_owned(),
                },
            };
            if let Ok(report) = &result {
                status.conflicts = report.conflicts.iter().map(ConflictView::from).collect();
            }
        });
    }

    /// Keeps `passphrase` for later rounds: in the keychain when there is
    /// one, else in memory for this run.
    async fn remember(&self, passphrase: &str) -> CommandResult<()> {
        let vault = Arc::clone(&vault(&self.app).0);
        if vault.can_save() {
            let secret = passphrase.to_owned();
            tauri::async_runtime::spawn_blocking(move || {
                vault.set(
                    &CredentialKind::sync_owner(),
                    CredentialKind::SyncPassphrase,
                    &secret,
                )
            })
            .await
            .map_err(std::io::Error::other)??;
        }
        self.session.lock().await.keys = Some(Keys::new(passphrase));
        Ok(())
    }

    /// Keeps the target's `password` for later rounds, like the passphrase.
    async fn remember_password(&self, password: &str) -> CommandResult<()> {
        let vault = Arc::clone(&vault(&self.app).0);
        if vault.can_save() {
            let secret = password.to_owned();
            tauri::async_runtime::spawn_blocking(move || {
                vault.set(
                    &CredentialKind::sync_owner(),
                    CredentialKind::SyncTargetPassword,
                    &secret,
                )
            })
            .await
            .map_err(std::io::Error::other)??;
        }
        self.session.lock().await.password = Some(Zeroizing::new(password.to_owned()));
        Ok(())
    }

    async fn forget(&self) {
        let vault = Arc::clone(&vault(&self.app).0);
        let _ = tauri::async_runtime::spawn_blocking(move || {
            for kind in [
                CredentialKind::SyncPassphrase,
                CredentialKind::SyncTargetPassword,
            ] {
                let _ = vault.delete(&CredentialKind::sync_owner(), kind);
            }
        })
        .await;
        let mut session = self.session.lock().await;
        session.keys = None;
        session.choices.clear();
        session.password = None;
        // The mirror only caches the target; no round runs while the
        // session is held.
        let mirror = self.git_mirror.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || std::fs::remove_dir_all(mirror)).await;
    }

    fn save_settings(&self, settings: &SyncSettings) -> CommandResult<()> {
        let value = serde_json::to_value(settings).map_err(std::io::Error::other)?;
        let state = self.app.state::<SettingsState>();
        let changes = state.changes();
        state.with(|store| {
            store.set(SyncSettings::SECTION, value.clone())?;
            changes.publish(SyncSettings::SECTION.into(), value, None);
            Ok(())
        })
    }
}

fn vault(app: &AppHandle) -> Vault {
    app.state::<Vault>().inner().clone()
}

/// This computer's synced data in the app's states. Applying goes through
/// them, so every Window hears the change.
struct AppData {
    app: AppHandle,
    touch: SyncTouch,
}

fn local_error(error: CommandError) -> SyncError {
    SyncError::Local(error.message().to_owned())
}

/// This computer's synced data as a document, and the stores' change counts.
pub(super) fn local_snapshot(
    hosts: &HostsState,
    snippets: &SnippetsState,
    settings: &SettingsState,
    stamp: &Stamp,
) -> CommandResult<(SyncDocument, Generations)> {
    let (groups, host_list, hosts_generation) = hosts.with(|store| {
        Ok((
            store.groups().to_vec(),
            store.list().to_vec(),
            store.generation(),
        ))
    })?;
    let (snippet_list, snippets_generation) =
        snippets.with(|store| Ok((store.list().to_vec(), store.generation())))?;
    let (sections, settings_generation) =
        settings.with(|store| Ok((store.sections().clone(), store.generation())))?;
    let document = SyncDocument::build(
        Snapshot {
            groups: &groups,
            hosts: &host_list,
            snippets: &snippet_list,
            settings: &sections,
        },
        stamp,
    );
    Ok((
        document,
        Generations {
            hosts: hosts_generation,
            snippets: snippets_generation,
            settings: settings_generation,
        },
    ))
}

impl LocalData for AppData {
    fn snapshot(&self, stamp: &Stamp) -> Result<(SyncDocument, Generations), SyncError> {
        local_snapshot(
            &self.app.state::<HostsState>(),
            &self.app.state::<SnippetsState>(),
            &self.app.state::<SettingsState>(),
            stamp,
        )
        .map_err(local_error)
    }

    fn apply(&self, document: &SyncDocument, since: &Generations) -> Result<bool, SyncError> {
        let stamp = Stamp {
            at: 0,
            by: String::new(),
        };
        let (here, now) = self.snapshot(&stamp)?;
        if now != *since {
            return Ok(false);
        }
        let stores: BTreeSet<Store> = document.changed_stores(&here);
        let data = document.data()?;
        self.touch.0.applying.store(true, Ordering::Relaxed);
        let result = apply_data(&self.app, data, &stores, since);
        self.touch.0.applying.store(false, Ordering::Relaxed);
        result.map_err(local_error)
    }
}

/// Writes `data` into the selected stores (or all stores when `stores` is `None`).
/// When `since` is `Some`, each store is written only if its generation still matches,
/// returning `Ok(false)` on a concurrent edit. When `touch_sync` is `true`, written
/// settings sections mark sync dirty (used by backup restore).
pub(super) fn apply_synced_data(
    app: &AppHandle,
    data: sshastra_core::sync::SyncedData,
    stores: Option<&BTreeSet<Store>>,
    since: Option<&Generations>,
    touch_sync: bool,
) -> CommandResult<bool> {
    if stores.is_none_or(|s| s.contains(&Store::Hosts)) {
        let hosts = app.state::<HostsState>();
        let removed = hosts.edit(|store| {
            if since.is_some_and(|g| store.generation() != g.hosts) {
                return Ok(None);
            }
            let kept: HashSet<&HostId> = data.hosts.iter().map(|host| &host.id).collect();
            let removed: Vec<HostId> = store
                .list()
                .iter()
                .filter(|host| !kept.contains(&host.id))
                .map(|host| host.id.clone())
                .collect();
            store.replace_synced(data.groups.clone(), data.hosts.clone())?;
            Ok(Some(removed))
        })?;
        let Some(removed) = removed else {
            return Ok(false);
        };
        forget_deleted_hosts(
            &app.state::<ForwardsState>(),
            &app.state::<ConnectionsState>(),
            &app.state::<Vault>(),
            &app.state::<CommandHistory>(),
            removed,
        );
    }
    if stores.is_none_or(|s| s.contains(&Store::Snippets)) {
        let applied = app.state::<SnippetsState>().edit(|store| {
            if since.is_some_and(|g| store.generation() != g.snippets) {
                return Ok(false);
            }
            store.replace_synced(data.snippets.clone())?;
            Ok(true)
        })?;
        if !applied {
            return Ok(false);
        }
    }
    if stores.is_none_or(|s| s.contains(&Store::Settings)) {
        let settings = app.state::<SettingsState>();
        let changes = settings.changes();
        let transfers = app.state::<TransfersState>();
        let hosts = app.state::<HostsState>();
        let applied = settings.with(|store| {
            if since.is_some_and(|g| store.generation() != g.settings) {
                return Ok(false);
            }
            let sections = Portability::table().sections_to_write(
                store.sections(),
                &data.settings,
                &data.triggers,
            );
            for (section, value) in sections {
                store.set(&section, value.clone())?;
                apply_saved_section(&section, store, &transfers, &hosts);
                if touch_sync {
                    settings.touch_sync(&section);
                }
                changes.publish(section, value, None);
            }
            Ok(true)
        })?;
        if !applied {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Writes `data` into the stores in `stores`, each only if it has not
/// changed since `since`; `false` when one had.
fn apply_data(
    app: &AppHandle,
    data: sshastra_core::sync::SyncedData,
    stores: &BTreeSet<Store>,
    since: &Generations,
) -> CommandResult<bool> {
    apply_synced_data(app, data, Some(stores), Some(since), false)
}

fn sync_error(error: SyncError) -> CommandError {
    CommandError::sync(error.kind(), error)
}

/// The current status, and every later change to this Window.
#[tauri::command]
pub fn sync_watch(
    window: WebviewWindow,
    sync: State<'_, Arc<SyncService>>,
    on_change: Channel<SyncStatus>,
) -> SyncStatus {
    sync.watches.subscribe(window.label(), on_change, || {
        sync.status.lock_or_recover().clone()
    })
}

/// Runs a round now.
#[tauri::command]
pub fn sync_now(sync: State<'_, Arc<SyncService>>) {
    sync.touch.now();
}

/// What joining a target would do.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetPreview {
    /// Whether the target already holds a sync file (joining asks for its
    /// passphrase; otherwise a new one is created).
    existing: bool,
    /// With a passphrase, the Merge preview of the target's data.
    preview: Option<RestorePreview>,
}

/// Whether `target` holds a sync file and, given its `passphrase`, what
/// joining it would add and which items differ. Nothing changes.
#[tauri::command]
pub async fn sync_preview(
    sync: State<'_, Arc<SyncService>>,
    hosts: State<'_, HostsState>,
    snippets: State<'_, SnippetsState>,
    settings: State<'_, SettingsState>,
    target: TargetConfig,
    passphrase: Option<String>,
    password: Option<String>,
) -> CommandResult<TargetPreview> {
    let password = password.map(Zeroizing::new);
    let opened = target
        .open(password.as_deref().map(String::as_str), &sync.git_mirror)
        .map_err(|e| sync_error(e.into()))?;
    let file = opened.read().await.map_err(|e| sync_error(e.into()))?;
    let (Some(file), Some(passphrase)) = (file.as_ref(), passphrase) else {
        return Ok(TargetPreview {
            existing: file.is_some(),
            preview: None,
        });
    };
    let bytes = file.bytes.clone();
    let remote = tauri::async_runtime::spawn_blocking(move || {
        Keys::new(&passphrase)
            .open(&bytes)
            .and_then(|document| Ok(document.at_current_versions()?))
    })
    .await
    .map_err(std::io::Error::other)?
    .map_err(sync_error)?;
    let stamp = Stamp {
        at: now_ms(),
        by: device_name(),
    };
    let (local, _) = local_snapshot(&hosts, &snippets, &settings, &stamp)?;
    Ok(TargetPreview {
        existing: true,
        preview: Some(restore::preview(&local, &remote, RestoreMode::Merge)),
    })
}

/// Turns sync on with `target`, keeping `passphrase` (checked against the
/// target's file by the first round) and the target's `password`, and runs
/// the first round from an empty base.
#[tauri::command]
pub async fn sync_enable(
    sync: State<'_, Arc<SyncService>>,
    target: TargetConfig,
    passphrase: String,
    password: Option<String>,
) -> CommandResult<()> {
    if passphrase.chars().count() < MIN_PASSPHRASE_CHARS {
        return Err(sync_error(SyncError::PassphraseTooShort));
    }
    let password = password.map(Zeroizing::new);
    SyncState::delete(&sync.state_path)?;
    sync.forget().await;
    sync.remember(&passphrase).await?;
    if let (true, Some(password)) = (target.signs_in(), &password) {
        sync.remember_password(password).await?;
    }
    sync.save_settings(&SyncSettings {
        enabled: true,
        target: Some(target),
    })?;
    sync.touch.now();
    Ok(())
}

/// Whether this computer has `git`, so a git repository can be a target.
#[tauri::command]
pub async fn sync_git_available() -> bool {
    git_available().await
}

/// Turns sync off: forgets the base and the passphrase, keeps the data.
#[tauri::command]
pub async fn sync_disable(sync: State<'_, Arc<SyncService>>) -> CommandResult<()> {
    let settings = sync.settings();
    sync.save_settings(&SyncSettings {
        enabled: false,
        target: settings.target,
    })?;
    SyncState::delete(&sync.state_path)?;
    sync.forget().await;
    sync.update(|status| {
        status.last_sync = None;
        status.conflicts.clear();
    });
    sync.touch.now();
    Ok(())
}

/// The passphrase for a locked target, or after it changed elsewhere.
#[tauri::command]
pub async fn sync_unlock(
    sync: State<'_, Arc<SyncService>>,
    passphrase: String,
) -> CommandResult<()> {
    sync.remember(&passphrase).await?;
    sync.touch.now();
    Ok(())
}

/// The target's password, after it changed or (without a keychain) after a
/// restart; the round started at once checks it.
#[tauri::command]
pub async fn sync_set_password(
    sync: State<'_, Arc<SyncService>>,
    password: String,
) -> CommandResult<()> {
    sync.remember_password(&Zeroizing::new(password)).await?;
    sync.touch.now();
    Ok(())
}

/// Answers a conflict; the round started at once carries it out.
#[tauri::command]
pub async fn sync_resolve(
    sync: State<'_, Arc<SyncService>>,
    kind: ItemKind,
    id: String,
    keep: Choice,
) -> CommandResult<()> {
    sync.session
        .lock()
        .await
        .choices
        .insert(ItemKey { kind, id }, keep);
    sync.touch.now();
    Ok(())
}

/// Whether `section` is one the sync service reads, so that a front-end
/// write cannot change the target behind its back.
pub(super) fn is_sync_section(section: &str) -> bool {
    section == SyncSettings::SECTION
}

/// Touches sync when `section` holds portable settings.
pub(super) fn touch_for_section(touch: &SyncTouch, section: &str) {
    if Portability::table().is_portable(section) {
        touch.touch();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_sync_section_names_a_webdav_target() {
        let settings: SyncSettings = serde_json::from_value(serde_json::json!({
            "enabled": true,
            "target": { "kind": "webdav", "url": "https://dav.example/sync", "username": "me" },
        }))
        .unwrap();
        let target = settings.active().unwrap();
        assert_eq!(
            target,
            &TargetConfig::WebDav {
                url: "https://dav.example/sync".into(),
                username: "me".into(),
            }
        );
        assert!(target.signs_in());
        assert!(target
            .open(Some("secret"), Path::new("/tmp/mirror"))
            .is_ok());
        let saved = serde_json::to_value(&settings).unwrap();
        assert_eq!(saved["target"]["kind"], "webdav");
    }

    #[test]
    fn the_sync_section_names_a_git_target_on_main_by_default() {
        let target: TargetConfig = serde_json::from_value(serde_json::json!({
            "kind": "git", "url": "git@example.com:me/sync.git",
        }))
        .unwrap();
        assert_eq!(
            target,
            TargetConfig::Git {
                url: "git@example.com:me/sync.git".into(),
                branch: "main".into(),
            }
        );
        assert!(!target.signs_in());
        assert!(target.open(None, Path::new("/tmp/mirror")).is_ok());
        assert_eq!(serde_json::to_value(&target).unwrap()["kind"], "git");
    }
}
