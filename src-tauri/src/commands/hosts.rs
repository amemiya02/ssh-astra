//! Host commands: the saved Host list (HostStore) with its Groups.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use sshastra_core::agent::{AgentPermission, OpenTerminal, TerminalOrigin};
use sshastra_core::host_import::{
    decode_text, parse_csv, parse_electerm, parse_finalshell, parse_mobaxterm, parse_putty,
    parse_securecrt, parse_windterm, parse_xshell, recognize_file, recognize_folder, ImportFormat,
    ImportIssue, ImportProblem, ParsedConfig,
};
use sshastra_core::hosts::{
    Bookmark, Group, GroupDefaults, GroupId, Host, HostDraft, HostId, HostStore, HostTagChange,
    HostTreeView, ImportChoices, ImportPreview, ImportReport, ImportSummary, ResolvedHost,
};
use sshastra_core::ssh_config::UserConfig;
use sshastra_core::terminal::{CommandHistory, TerminalRegistry};
use tauri::{ipc::Channel, State, WebviewWindow};
use tokio::sync::watch;

use super::connections::ConnectionsState;
use super::forwards::ForwardsState;
use super::session_folder::{read_session_folder, SkipReason};
use super::ssh_config_export::OpenSshSync;
use super::sync::SyncTouch;
use super::watch::Watcher;
use crate::commands::credentials::Vault;
use crate::error::{CommandError, CommandResult};

/// The HostStore, or why it could not be loaded at startup (e.g. a damaged
/// file, which is left untouched rather than overwritten).
#[derive(Clone)]
pub struct HostsState {
    store: Arc<Mutex<Result<HostStore, CommandError>>>,
    changes: Arc<Watcher<HostTreeChange>>,
    open_ssh: Arc<OpenSshSync>,
    approvals: Arc<Mutex<HashMap<HostId, watch::Sender<()>>>>,
    sync: SyncTouch,
    imports: Arc<Mutex<PendingImports>>,
}

/// Each Window's import preview waiting for the user's choices: the parsed
/// source, so that the commit saves exactly what the preview showed.
#[derive(Default)]
struct PendingImports {
    next: u64,
    by_window: HashMap<String, (u64, ParsedSource)>,
}

enum ParsedSource {
    Parsed(ParsedConfig),
    OpenSsh(UserConfig),
}

#[derive(Clone, Serialize)]
pub struct HostTreeChange {
    tree: HostTreeView,
}

#[derive(Serialize)]
pub struct SharedHostTree {
    #[serde(flatten)]
    tree: HostTreeView,
    shared: bool,
}

impl HostsState {
    pub fn new(store: Result<HostStore, CommandError>, open_ssh: OpenSshSync) -> Self {
        Self {
            store: Arc::new(Mutex::new(store)),
            changes: Arc::default(),
            open_ssh: Arc::new(open_ssh),
            approvals: Arc::default(),
            sync: SyncTouch::default(),
            imports: Arc::default(),
        }
    }

    /// Saved changes tell sync through `sync`.
    pub fn with_sync(mut self, sync: SyncTouch) -> Self {
        self.sync = sync;
        self
    }

    pub(super) fn open_ssh(&self) -> &OpenSshSync {
        &self.open_ssh
    }

    /// Runs `f` on every Host resolved, as the OpenSSH config fragment writes them.
    pub(super) fn with_export_hosts<T>(&self, f: impl FnOnce(Option<&[Host]>) -> T) -> T {
        let guard = self.store.lock().unwrap_or_else(|p| p.into_inner());
        let hosts = guard.as_ref().ok().map(HostStore::resolved_hosts);
        f(hosts.as_deref())
    }

    pub fn with<T>(&self, f: impl FnOnce(&mut HostStore) -> CommandResult<T>) -> CommandResult<T> {
        let mut guard = self.store.lock().unwrap_or_else(|p| p.into_inner());
        match guard.as_mut() {
            Ok(store) => f(store),
            Err(e) => Err(e.clone()),
        }
    }

    /// Publish the committed tree in the same order as its writes.
    pub(super) fn edit<T>(
        &self,
        f: impl FnOnce(&mut HostStore) -> CommandResult<T>,
    ) -> CommandResult<T> {
        self.with(|store| {
            let generation = store.generation();
            let result = f(store)?;
            if store.generation() != generation {
                self.sync.touch();
            }
            self.approvals
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .retain(|id, pending| {
                    pending.receiver_count() != 0
                        && store
                            .get(id)
                            .is_some_and(|host| host.agent_access == AgentPermission::Approval)
                });
            self.changes.send(HostTreeChange { tree: store.view() });
            self.open_ssh.rebuild(&store.resolved_hosts(), None);
            Ok(result)
        })
    }

    /// A revocation closes the receiver even if permission is then granted again.
    pub(super) fn watch_agent_approval(&self, id: &HostId) -> Option<watch::Receiver<()>> {
        self.with(|store| {
            if !store
                .get(id)
                .is_some_and(|host| host.agent_access == AgentPermission::Approval)
            {
                return Ok(None);
            }
            let mut pending = self.approvals.lock().unwrap_or_else(|p| p.into_inner());
            pending.retain(|_, watch| watch.receiver_count() != 0);
            Ok(Some(
                pending
                    .entry(id.clone())
                    .or_insert_with(|| watch::Sender::new(()))
                    .subscribe(),
            ))
        })
        .ok()
        .flatten()
    }

    pub(crate) fn unwatch(&self, label: &str) {
        self.forget_import(label);
        self.changes.unsubscribe(label);
        self.open_ssh.forget_preview(label);
    }

    pub(crate) fn agent_terminals(&self, registry: &TerminalRegistry) -> Vec<OpenTerminal> {
        self.with(|store| {
            Ok(registry
                .saved_terminals()
                .into_iter()
                .filter_map(|(id, metadata)| {
                    let host = store.get(&metadata.host)?;
                    if host.agent_access.is_off() {
                        return None;
                    }
                    let state = metadata.snapshot();
                    Some(OpenTerminal {
                        id,
                        origin: TerminalOrigin::Saved {
                            name: host.name.clone(),
                            permission: host.agent_access,
                        },
                        title: state.title,
                        cwd: state.cwd,
                        status: state.status?,
                    })
                })
                .collect())
        })
        .unwrap_or_default()
    }
}

/// Every Host, resolved (values left to Groups filled in).
#[tauri::command]
pub fn hosts_list(hosts: State<'_, HostsState>) -> CommandResult<Vec<Host>> {
    hosts.with(|store| Ok(store.resolved_hosts()))
}

/// Adds a Host (`id` omitted) as the last one in `group_id`, or replaces the
/// Host with `id` (which keeps its Group).
#[tauri::command]
pub fn host_save(
    hosts: State<'_, HostsState>,
    id: Option<HostId>,
    draft: HostDraft,
    group_id: Option<GroupId>,
) -> CommandResult<ResolvedHost> {
    hosts.edit(|store| {
        let saved = match id {
            Some(id) => store.upsert(Some(id), draft)?,
            None => store.create(draft, group_id)?,
        };
        Ok(store.resolve(&saved.id)?)
    })
}

/// Replaces Group `id`'s defaults for the Hosts inside it.
#[tauri::command]
pub fn group_set_defaults(
    hosts: State<'_, HostsState>,
    id: GroupId,
    defaults: GroupDefaults,
) -> CommandResult<HostTreeView> {
    hosts.edit(|store| {
        store.set_group_defaults(&id, defaults)?;
        Ok(store.view())
    })
}

#[tauri::command]
pub fn host_bookmark_add(
    hosts: State<'_, HostsState>,
    host_id: HostId,
    path: String,
) -> CommandResult<Bookmark> {
    hosts.edit(|store| Ok(store.add_bookmark(&host_id, &path)?))
}

#[tauri::command]
pub fn host_bookmark_rename(
    hosts: State<'_, HostsState>,
    host_id: HostId,
    path: String,
    name: String,
) -> CommandResult<Bookmark> {
    hosts.edit(|store| Ok(store.rename_bookmark(&host_id, &path, &name)?))
}

#[tauri::command]
pub fn host_bookmark_delete(
    hosts: State<'_, HostsState>,
    host_id: HostId,
    path: String,
) -> CommandResult<()> {
    hosts.edit(|store| Ok(store.delete_bookmark(&host_id, &path)?))
}

/// Deletes a Host and its Command history, stopping its running Port forwards
/// and, in the background, clearing its saved credentials.
#[tauri::command]
pub fn host_delete(
    hosts: State<'_, HostsState>,
    forwards: State<'_, ForwardsState>,
    connections: State<'_, ConnectionsState>,
    vault: State<'_, Vault>,
    history: State<'_, CommandHistory>,
    id: HostId,
) -> CommandResult<()> {
    delete_saved_hosts(&hosts, &forwards, &connections, &vault, &history, vec![id])?;
    Ok(())
}

#[tauri::command]
pub fn hosts_batch_delete(
    hosts: State<'_, HostsState>,
    forwards: State<'_, ForwardsState>,
    connections: State<'_, ConnectionsState>,
    vault: State<'_, Vault>,
    history: State<'_, CommandHistory>,
    ids: Vec<HostId>,
) -> CommandResult<HostTreeView> {
    delete_saved_hosts(&hosts, &forwards, &connections, &vault, &history, ids)
}

fn delete_saved_hosts(
    hosts: &HostsState,
    forwards: &ForwardsState,
    connections: &ConnectionsState,
    vault: &Vault,
    history: &CommandHistory,
    mut ids: Vec<HostId>,
) -> CommandResult<HostTreeView> {
    let mut seen = HashSet::new();
    ids.retain(|id| seen.insert(id.clone()));
    let tree = hosts.edit(|store| {
        store.delete_hosts(&ids)?;
        Ok(store.view())
    })?;
    forget_deleted_hosts(forwards, connections, vault, history, ids);
    Ok(tree)
}

/// Lets go of everything kept for Hosts that are no longer saved: Command
/// history, Port forwards, held Connections and saved credentials.
pub(super) fn forget_deleted_hosts(
    forwards: &ForwardsState,
    connections: &ConnectionsState,
    vault: &Vault,
    history: &CommandHistory,
    ids: Vec<HostId>,
) {
    for id in &ids {
        if let Err(error) = history.clear(id) {
            log::warn!(
                "Could not remove Command history for a deleted Host: {:?}",
                error.kind()
            );
        }
        forwards.forwarder.forget_host(id);
        connections.release(id);
    }
    let vault = vault.clone();
    // Best effort: an entry left behind is unreachable, never shown again.
    tauri::async_runtime::spawn(async move {
        for id in ids {
            let _ = vault.clear(id).await;
        }
    });
}

/// Every Group and Host, siblings in display order.
#[tauri::command]
pub fn host_tree(hosts: State<'_, HostsState>) -> CommandResult<HostTreeView> {
    hosts.with(|store| Ok(store.view()))
}

/// Returns the saved tree and streams all later edits to this Window.
#[tauri::command]
pub fn host_tree_watch(
    window: WebviewWindow,
    hosts: State<'_, HostsState>,
    on_change: Channel<HostTreeChange>,
) -> CommandResult<SharedHostTree> {
    hosts.with(|store| {
        Ok(hosts
            .changes
            .subscribe(window.label(), on_change, || SharedHostTree {
                tree: store.view(),
                shared: true,
            }))
    })
}

/// Saves a copy of a Host as `name`, right after the original.
#[tauri::command]
pub fn host_duplicate(
    hosts: State<'_, HostsState>,
    id: HostId,
    name: String,
) -> CommandResult<ResolvedHost> {
    hosts.edit(|store| {
        let copy = store.duplicate_host(&id, &name)?;
        Ok(store.resolve(&copy.id)?)
    })
}

/// Offers legacy algorithms to Host `id` from its next connect, the fix a
/// negotiation failure offers (`noCommonAlgorithm` with `legacyFix`).
#[tauri::command]
pub fn host_allow_legacy_algorithms(
    hosts: State<'_, HostsState>,
    id: HostId,
) -> CommandResult<ResolvedHost> {
    hosts.edit(|store| {
        store.allow_legacy_algorithms(&id)?;
        Ok(store.resolve(&id)?)
    })
}

/// Moves a Host into `group_id` (`None`: the top level) at `index`.
#[tauri::command]
pub fn host_move(
    hosts: State<'_, HostsState>,
    id: HostId,
    group_id: Option<GroupId>,
    index: usize,
) -> CommandResult<HostTreeView> {
    hosts.edit(|store| {
        store.move_host(&id, group_id, index)?;
        Ok(store.view())
    })
}

#[tauri::command]
pub fn hosts_batch_move(
    hosts: State<'_, HostsState>,
    ids: Vec<HostId>,
    group_id: Option<GroupId>,
) -> CommandResult<HostTreeView> {
    hosts.edit(|store| {
        store.move_hosts(&ids, group_id)?;
        Ok(store.view())
    })
}

#[tauri::command]
pub fn hosts_batch_tag(
    hosts: State<'_, HostsState>,
    ids: Vec<HostId>,
    change: HostTagChange,
    tag: String,
) -> CommandResult<HostTreeView> {
    hosts.edit(|store| {
        store.edit_host_tags(&ids, change, &tag)?;
        Ok(store.view())
    })
}

#[tauri::command]
pub fn group_create(
    hosts: State<'_, HostsState>,
    name: String,
    parent_id: Option<GroupId>,
) -> CommandResult<Group> {
    hosts.edit(|store| Ok(store.create_group(&name, parent_id)?))
}

#[tauri::command]
pub fn group_rename(
    hosts: State<'_, HostsState>,
    id: GroupId,
    name: String,
) -> CommandResult<Group> {
    hosts.edit(|store| Ok(store.rename_group(&id, &name)?))
}

/// Deletes a Group; its contents move up into its parent.
#[tauri::command]
pub fn group_delete(hosts: State<'_, HostsState>, id: GroupId) -> CommandResult<HostTreeView> {
    hosts.edit(|store| {
        store.delete_group(&id)?;
        Ok(store.view())
    })
}

/// Moves a Group under `parent_id` (`None`: the top level) at `index`.
#[tauri::command]
pub fn group_move(
    hosts: State<'_, HostsState>,
    id: GroupId,
    parent_id: Option<GroupId>,
    index: usize,
) -> CommandResult<HostTreeView> {
    hosts.edit(|store| {
        store.move_group(&id, parent_id, index)?;
        Ok(store.view())
    })
}

/// The Host list after an import, and what the import did.
#[derive(Serialize)]
pub struct SourceImportResult {
    tree: HostTreeView,
    report: ImportReport,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum HostImportSource {
    SshConfig,
    Csv { path: PathBuf },
    Putty { path: PathBuf },
    Mobaxterm { path: PathBuf },
    Xshell { path: PathBuf },
    Securecrt { path: PathBuf },
    Windterm { path: PathBuf },
    Finalshell { path: PathBuf },
    Electerm { path: PathBuf },
}

/// A parsed import source waiting for the user's choices.
#[derive(Serialize)]
pub struct SourcePreview {
    /// Names this preview to [`hosts_import_commit`].
    id: u64,
    #[serde(flatten)]
    preview: ImportPreview,
}

impl HostsState {
    fn hold_import(&self, window: &str, parsed: ParsedSource) -> CommandResult<SourcePreview> {
        let preview = self.with(|store| {
            Ok(match &parsed {
                ParsedSource::Parsed(parsed) => store.preview_import(parsed),
                ParsedSource::OpenSsh(user) => store.preview_open_ssh(user),
            })
        })?;
        let mut imports = self.imports.lock().unwrap_or_else(|p| p.into_inner());
        imports.next += 1;
        let id = imports.next;
        imports.by_window.insert(window.to_owned(), (id, parsed));
        Ok(SourcePreview { id, preview })
    }

    fn take_import(&self, window: &str, id: u64) -> CommandResult<ParsedSource> {
        let mut imports = self.imports.lock().unwrap_or_else(|p| p.into_inner());
        match imports.by_window.remove(window) {
            Some((held, parsed)) if held == id => Ok(parsed),
            Some(other) => {
                imports.by_window.insert(window.to_owned(), other);
                Err(CommandError::import_preview_expired())
            }
            None => Err(CommandError::import_preview_expired()),
        }
    }

    fn forget_import(&self, window: &str) {
        self.imports
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .by_window
            .remove(window);
    }
}

/// Reads and parses the selected source and returns what it offers. Nothing
/// is saved until [`hosts_import_commit`]; a newer preview in the same Window
/// replaces this one.
#[tauri::command]
pub async fn hosts_import_preview(
    window: WebviewWindow,
    hosts: State<'_, HostsState>,
    source: HostImportSource,
) -> CommandResult<SourcePreview> {
    let state = hosts.inner().clone();
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let parsed = match source {
            HostImportSource::SshConfig => {
                ParsedSource::OpenSsh(state.open_ssh().read_user_config()?)
            }
            source => ParsedSource::Parsed(read_import_source(source)?),
        };
        state.hold_import(&label, parsed)
    })
    .await
    .map_err(std::io::Error::other)?
}

/// Saves the entries of preview `id` that `choices` checks, in one import.
#[tauri::command]
pub fn hosts_import_commit(
    window: WebviewWindow,
    hosts: State<'_, HostsState>,
    id: u64,
    choices: ImportChoices,
) -> CommandResult<SourceImportResult> {
    let parsed = hosts.take_import(window.label(), id)?;
    hosts.edit(|store| {
        let report = match parsed {
            ParsedSource::Parsed(parsed) => store.import_chosen(parsed, &choices)?,
            ParsedSource::OpenSsh(user) => store.import_open_ssh_chosen(user, &choices)?,
        };
        Ok(SourceImportResult {
            tree: store.view(),
            report,
        })
    })
}

/// Drops the Window's import preview without saving anything.
#[tauri::command]
pub fn hosts_import_cancel(window: WebviewWindow, hosts: State<'_, HostsState>) {
    hosts.forget_import(window.label());
}

/// Which app the chosen file or folder comes from, told by its content.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecognizedSource {
    folder: bool,
    /// `None`: no source recognized it, so the user chooses.
    format: Option<ImportFormat>,
}

/// Tells which source the file or folder at `path` is, reading it only.
#[tauri::command]
pub async fn hosts_import_recognize(path: PathBuf) -> CommandResult<RecognizedSource> {
    Ok(
        tauri::async_runtime::spawn_blocking(move || recognize_source(&path))
            .await
            .map_err(std::io::Error::other)??,
    )
}

fn recognize_source(path: &Path) -> std::io::Result<RecognizedSource> {
    if !std::fs::metadata(path)?.is_dir() {
        return Ok(RecognizedSource {
            folder: false,
            format: recognize_file(&std::fs::read(path)?),
        });
    }
    let layouts: Vec<_> = ImportFormat::ALL
        .iter()
        .map(|format| format.layout())
        .collect();
    let snapshot = read_session_folder(path, &|name| {
        layouts.iter().any(|layout| layout.holds(name))
    })?;
    Ok(RecognizedSource {
        folder: true,
        format: recognize_folder(
            snapshot
                .files
                .iter()
                .map(|(path, bytes)| (path.as_path(), bytes.as_slice())),
        ),
    })
}

fn read_import_source(source: HostImportSource) -> std::io::Result<ParsedConfig> {
    match source {
        HostImportSource::SshConfig => unreachable!("read as the user config"),
        HostImportSource::Csv { path } => {
            let bytes = std::fs::read(path)?;
            let text = decode_text(&bytes).ok_or_else(|| {
                std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "the file's text does not match its byte order mark",
                )
            })?;
            Ok(parse_csv(&text))
        }
        HostImportSource::Putty { path } => {
            std::fs::read(path).map(|bytes| parse_putty(&bytes, &local_username()))
        }
        HostImportSource::Mobaxterm { path } => {
            std::fs::read(path).map(|bytes| parse_mobaxterm(&bytes, &local_username()))
        }
        HostImportSource::Xshell { path } => read_import_folder(&path, SessionFolderSource::Xshell),
        HostImportSource::Securecrt { path } => {
            read_import_folder(&path, SessionFolderSource::Securecrt)
        }
        HostImportSource::Windterm { path } => {
            std::fs::read(path).map(|bytes| parse_windterm(&bytes, &local_username()))
        }
        HostImportSource::Finalshell { path } => {
            read_import_folder(&path, SessionFolderSource::Finalshell)
        }
        HostImportSource::Electerm { path } => {
            std::fs::read(path).map(|bytes| parse_electerm(&bytes, &local_username()))
        }
    }
}

enum SessionFolderSource {
    Xshell,
    Securecrt,
    Finalshell,
}

fn read_import_folder(path: &Path, source: SessionFolderSource) -> std::io::Result<ParsedConfig> {
    let (format, unreadable, limit) = match source {
        SessionFolderSource::Xshell => (
            ImportFormat::Xshell,
            ImportProblem::XshellFile,
            ImportProblem::XshellFolderLimit,
        ),
        SessionFolderSource::Securecrt => (
            ImportFormat::Securecrt,
            ImportProblem::SecurecrtFile,
            ImportProblem::SecurecrtFolderLimit,
        ),
        SessionFolderSource::Finalshell => (
            ImportFormat::Finalshell,
            ImportProblem::FinalshellFile,
            ImportProblem::FinalshellFolderLimit,
        ),
    };
    let layout = format.layout();
    let snapshot = read_session_folder(path, &|name| layout.reads(name))?;
    let files = snapshot
        .files
        .iter()
        .map(|(path, bytes)| (path.as_path(), bytes.as_slice()));
    let local_user = local_username();
    let mut parsed = match source {
        SessionFolderSource::Xshell => parse_xshell(files, &local_user),
        SessionFolderSource::Securecrt => parse_securecrt(files, &local_user),
        SessionFolderSource::Finalshell => parse_finalshell(files, &local_user),
    };
    parsed
        .issues
        .extend(snapshot.skipped.into_iter().map(|(path, reason)| {
            ImportIssue {
                entry: path
                    .iter()
                    .map(|part| part.to_str())
                    .collect::<Option<Vec<_>>>()
                    .map(|parts| parts.join("/"))
                    .filter(|name| !name.chars().any(char::is_control))
                    .unwrap_or_default(),
                line: None,
                dropped: true,
                problem: match reason {
                    SkipReason::Unreadable => unreadable.clone(),
                    SkipReason::Limit => limit.clone(),
                },
            }
        }));
    Ok(parsed)
}

pub(super) fn local_username() -> String {
    std::env::var_os(if cfg!(windows) { "USERNAME" } else { "USER" })
        .filter(|user| !user.is_empty())
        .map(|user| user.to_string_lossy().into_owned())
        .unwrap_or_else(|| "root".to_owned())
}

#[cfg(test)]
mod source_import_tests {
    use super::*;
    use std::fs;

    #[test]
    fn a_window_commits_only_its_latest_preview_and_only_once() {
        use super::super::ssh_config_export::OpenSshSettings;
        use sshastra_core::ssh::ConnectionSettings;

        let home = tempfile::tempdir().unwrap();
        let sync = OpenSshSync::new(
            None,
            OpenSshSettings::default(),
            ConnectionSettings::default(),
            Arc::default(),
        );
        let path = home.path().join("hosts.json");
        let hosts = HostsState::new(Ok(HostStore::open(&path).unwrap()), sync);
        let csv = |name: &str| {
            parse_csv(&format!(
                "Name,Address,Username\n{name},a.example.test,ops\n"
            ))
        };
        let first = hosts
            .hold_import("main", ParsedSource::Parsed(csv("first")))
            .unwrap();
        let other = hosts
            .hold_import("other", ParsedSource::Parsed(csv("other")))
            .unwrap();
        let second = hosts
            .hold_import("main", ParsedSource::Parsed(csv("second")))
            .unwrap();
        assert_eq!(second.preview.hosts[0].name, "second");

        let expired = |result: CommandResult<ParsedSource>| {
            serde_json::to_value(result.err().unwrap()).unwrap()["kind"] == "importPreviewExpired"
        };
        assert!(expired(hosts.take_import("main", first.id)));
        assert!(expired(hosts.take_import("main", other.id)));
        assert!(hosts.take_import("main", second.id).is_ok());
        assert!(expired(hosts.take_import("main", second.id)));

        hosts.unwatch("other");
        assert!(expired(hosts.take_import("other", other.id)));
        assert!(hosts.with(|store| Ok(store.list().is_empty())).unwrap());
    }

    #[test]
    #[cfg(unix)]
    fn xshell_source_reads_only_regular_sessions_under_the_selected_folder() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("Sessions");
        let external = temp.path().join("Unselected");
        fs::create_dir_all(root.join("Work/Production")).unwrap();
        fs::create_dir(&external).unwrap();
        let session = "[CONNECTION]\nProtocol=SSH\nHost=host.example.test\n";
        fs::write(root.join("Work/Production/Build.XSH"), session).unwrap();
        fs::write(root.join("Not a session.txt"), session).unwrap();
        fs::write(external.join("Outside.xsh"), session).unwrap();
        symlink(external.join("Outside.xsh"), root.join("Linked.xsh")).unwrap();
        symlink(&external, root.join("Linked folder")).unwrap();

        let source =
            serde_json::from_value(serde_json::json!({ "kind": "xshell", "path": root })).unwrap();
        let parsed = read_import_source(source).unwrap();
        assert_eq!(parsed.hosts.len(), 1);
        assert_eq!(parsed.hosts[0].name, "Build");
        assert_eq!(parsed.hosts[0].group_path, ["Work", "Production"]);
        assert!(parsed
            .issues
            .iter()
            .any(|issue| issue.entry == "Linked.xsh" && issue.dropped));
        assert!(!format!("{parsed:?}").contains("Unselected"));
    }

    #[test]
    fn securecrt_source_reads_ini_sessions_and_ignores_reserved_files() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("Work")).unwrap();
        let session = "S:\"Protocol Name\"=SSH2\nS:\"Hostname\"=host.example.test\n";
        fs::write(root.path().join("Work/Build.INI"), session).unwrap();
        fs::write(root.path().join("Other.xsh"), session).unwrap();
        fs::write(root.path().join("Work/__FolderData__.ini"), session).unwrap();
        for file in ["DEFAULT.ini", "Oversized.ini"] {
            fs::File::create(root.path().join(file))
                .unwrap()
                .set_len(1024 * 1024)
                .unwrap();
        }

        let source =
            serde_json::from_value(serde_json::json!({ "kind": "securecrt", "path": root.path() }))
                .unwrap();
        let parsed = read_import_source(source).unwrap();
        assert_eq!(parsed.hosts.len(), 1);
        assert_eq!(parsed.hosts[0].name, "Build");
        assert_eq!(parsed.hosts[0].group_path, ["Work"]);
        let skipped: Vec<_> = parsed.issues.iter().filter(|issue| issue.dropped).collect();
        assert_eq!(skipped.len(), 1);
        assert_eq!(skipped[0].entry, "Oversized.ini");
        assert_eq!(skipped[0].problem, ImportProblem::SecurecrtFolderLimit);
        assert_eq!(
            serde_json::to_value(&skipped[0].problem).unwrap(),
            serde_json::json!({ "kind": "securecrtFolderLimit" }),
        );
    }

    #[test]
    fn xshell_source_reports_oversized_files_without_losing_other_sessions() {
        let root = tempfile::tempdir().unwrap();
        fs::write(
            root.path().join("Build.xsh"),
            "[CONNECTION]\nProtocol=SSH\nHost=host.example.test\n",
        )
        .unwrap();
        let oversized = fs::File::create(root.path().join("Oversized.xsh")).unwrap();
        oversized.set_len(1024 * 1024).unwrap();

        let parsed = read_import_source(HostImportSource::Xshell {
            path: root.path().to_owned(),
        })
        .unwrap();
        assert_eq!(parsed.hosts[0].name, "Build");
        assert_eq!(parsed.hosts.len(), 1);
        assert!(parsed
            .issues
            .iter()
            .any(|issue| issue.entry == "Oversized.xsh"
                && issue.problem == ImportProblem::XshellFolderLimit
                && issue.dropped));
    }

    #[test]
    fn recognizes_a_chosen_file_or_folder_by_its_content() {
        let temp = tempfile::tempdir().unwrap();
        let sessions = temp.path().join("Sessions");
        fs::create_dir_all(sessions.join("Work")).unwrap();
        fs::write(
            sessions.join("Work/Build.ini"),
            "S:\"Protocol Name\"=SSH2\nS:\"Hostname\"=host.example.test\n",
        )
        .unwrap();
        fs::write(sessions.join("readme.txt"), "notes").unwrap();
        let recognized = |path: &Path| recognize_source(path).unwrap();
        assert_eq!(
            recognized(&sessions),
            RecognizedSource {
                folder: true,
                format: Some(ImportFormat::Securecrt),
            }
        );
        assert_eq!(
            recognized(&sessions.join("readme.txt")),
            RecognizedSource {
                folder: false,
                format: None,
            }
        );
        let list = temp.path().join("hosts.txt");
        fs::write(&list, "Name,Address,Username\nweb,web.example.test,ops\n").unwrap();
        assert_eq!(
            recognized(&list),
            RecognizedSource {
                folder: false,
                format: Some(ImportFormat::Csv),
            }
        );
        assert!(recognize_source(&temp.path().join("missing")).is_err());
    }

    #[test]
    fn csv_source_reads_gbk_text() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("hosts.csv");
        // "Name,Address,Username" then a Host named 测试 in GBK.
        fs::write(
            &path,
            b"Name,Address,Username\r\n\xb2\xe2\xca\xd4,web.example.test,ops\r\n",
        )
        .unwrap();
        let parsed = read_import_source(HostImportSource::Csv { path }).unwrap();
        assert_eq!(parsed.hosts[0].name, "测试");
    }

    #[test]
    fn finalshell_source_reads_connections_and_folder_files_under_the_selected_folder() {
        let temp = tempfile::tempdir().unwrap();
        let conn = temp.path().join("conn");
        fs::create_dir_all(conn.join("f1")).unwrap();
        fs::write(
            conn.join("f1/folder.json"),
            r#"{"id":"f1","name":"Work","parent_id":"root"}"#,
        )
        .unwrap();
        let connection = r#"{"name":"Web","host":"web.example.test","user_name":"ops","conection_type":100,"parent_id":"f1","password":"FINALSHELL_TEST_SECRET"}"#;
        fs::write(conn.join("f1/a1_connect_config.json"), connection).unwrap();
        fs::write(conn.join("config.json"), connection).unwrap();
        assert_eq!(
            recognize_source(&conn).unwrap(),
            RecognizedSource {
                folder: true,
                format: Some(ImportFormat::Finalshell),
            }
        );
        let source =
            serde_json::from_value(serde_json::json!({ "kind": "finalshell", "path": conn }))
                .unwrap();
        let parsed = read_import_source(source).unwrap();
        assert_eq!(parsed.hosts.len(), 1, "{:?}", parsed.issues);
        assert_eq!(parsed.hosts[0].name, "Web");
        assert_eq!(parsed.hosts[0].group_path, ["Work"]);
        assert!(!format!("{parsed:?}").contains("FINALSHELL_TEST_SECRET"));
    }

    #[test]
    fn windterm_source_reads_its_session_file() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("user.sessions");
        fs::write(
            &path,
            r#"[{"session.label":"Web","session.group":"Work>Web","session.protocol":"SSH","session.target":"ops@web.example.test","session.autoLogin":"WINDTERM_TEST_SECRET"}]"#,
        )
        .unwrap();
        assert_eq!(
            recognize_source(&path).unwrap(),
            RecognizedSource {
                folder: false,
                format: Some(ImportFormat::Windterm),
            }
        );
        let source =
            serde_json::from_value(serde_json::json!({ "kind": "windterm", "path": path }))
                .unwrap();
        let parsed = read_import_source(source).unwrap();
        assert_eq!(parsed.hosts[0].name, "Web");
        assert_eq!(parsed.hosts[0].group_path, ["Work", "Web"]);
        assert!(!format!("{parsed:?}").contains("WINDTERM_TEST_SECRET"));
    }

    #[test]
    fn electerm_source_reads_its_bookmarks_export() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("bookmarks-2026-11-29-10-00-00.json");
        fs::write(
            &path,
            r#"{"bookmarkGroups":[{"id":"g1","title":"Work","bookmarkIds":["b1"],"bookmarkGroupIds":[]}],"bookmarks":[{"id":"b1","type":"ssh","title":"Web","host":"web.example.test","username":"ops","password":"ELECTERM_TEST_SECRET"}]}"#,
        )
        .unwrap();
        assert_eq!(
            recognize_source(&path).unwrap(),
            RecognizedSource {
                folder: false,
                format: Some(ImportFormat::Electerm),
            }
        );
        let source =
            serde_json::from_value(serde_json::json!({ "kind": "electerm", "path": path }))
                .unwrap();
        let parsed = read_import_source(source).unwrap();
        assert_eq!(parsed.hosts[0].name, "Web");
        assert_eq!(parsed.hosts[0].group_path, ["Work"]);
        assert!(!format!("{parsed:?}").contains("ELECTERM_TEST_SECRET"));
    }
}

/// Writes the whole Host list or a selection as a credential-free export file.
#[tauri::command]
pub fn hosts_export(
    hosts: State<'_, HostsState>,
    path: PathBuf,
    ids: Option<Vec<HostId>>,
) -> CommandResult<()> {
    hosts.with(|store| match ids {
        Some(ids) => Ok(store.export_selection_to(&ids, &path)?),
        None => Ok(store.export_to(&path)?),
    })
}

/// What `hosts_import` added, and the Host list afterwards.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    summary: ImportSummary,
    tree: HostTreeView,
}

/// Adds the Groups and Hosts of the export file at `path`; Hosts whose name
/// is taken are skipped.
#[tauri::command]
pub fn hosts_import(hosts: State<'_, HostsState>, path: PathBuf) -> CommandResult<ImportResult> {
    hosts.edit(|store| {
        let summary = store.import_from(&path)?;
        Ok(ImportResult {
            summary,
            tree: store.view(),
        })
    })
}
