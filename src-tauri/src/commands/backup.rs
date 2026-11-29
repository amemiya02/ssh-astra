//! Backup export and restore (ADR 0003). The passphrase is used once and
//! never kept; an opened Backup waits in memory for the user's answer to its
//! preview.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde::Serialize;
use serde_json::{Map, Value};
use sshastra_core::hosts::HostId;
use sshastra_core::sync::backup::{self, BackupError};
use sshastra_core::sync::container::ContainerError;
use sshastra_core::sync::restore::{self, RestoreChoices, RestoreMode, RestorePreview};
use sshastra_core::sync::{DocumentError, Portability, Snapshot, Stamp, SyncDocument};
use sshastra_core::terminal::CommandHistory;
use tauri::State;

use super::connections::ConnectionsState;
use super::credentials::Vault;
use super::forwards::ForwardsState;
use super::hosts::{forget_deleted_hosts, HostsState};
use super::settings::{apply_saved_section, SettingsState};
use super::snippets::SnippetsState;
use super::transfers::TransfersState;
use crate::error::{CommandError, CommandResult};

/// Backups opened for a restore, by token, until restored or discarded.
#[derive(Default)]
pub struct BackupState {
    opened: Mutex<HashMap<String, SyncDocument>>,
    next: AtomicU64,
}

/// An opened Backup and what each restore mode would do.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedBackup {
    token: String,
    written_at: u64,
    written_by: String,
    merge: RestorePreview,
    replace: RestorePreview,
}

fn stamp() -> Stamp {
    Stamp {
        at: backup::now_ms(),
        by: backup::device_name(),
    }
}

/// This computer's data as a sync document.
fn local_document(
    hosts: &HostsState,
    snippets: &SnippetsState,
    settings: &SettingsState,
) -> CommandResult<SyncDocument> {
    let (groups, host_list) =
        hosts.with(|store| Ok((store.groups().to_vec(), store.list().to_vec())))?;
    let snippet_list = snippets.with(|store| Ok(store.list().to_vec()))?;
    let sections: Map<String, Value> = settings.with(|store| Ok(store.sections().clone()))?;
    Ok(SyncDocument::build(
        Snapshot {
            groups: &groups,
            hosts: &host_list,
            snippets: &snippet_list,
            settings: &sections,
        },
        &stamp(),
    ))
}

/// Writes every Host, Group, Snippet, Trigger and portable setting to `path`,
/// encrypted under `passphrase`.
#[tauri::command]
pub async fn backup_export(
    hosts: State<'_, HostsState>,
    snippets: State<'_, SnippetsState>,
    settings: State<'_, SettingsState>,
    path: PathBuf,
    passphrase: String,
) -> CommandResult<()> {
    let document = local_document(&hosts, &snippets, &settings)?;
    tauri::async_runtime::spawn_blocking(move || backup::export_to(&path, &passphrase, &document))
        .await
        .map_err(std::io::Error::other)??;
    Ok(())
}

/// Decrypts the Backup at `path` and previews both restore modes; nothing
/// changes yet.
#[tauri::command]
pub async fn backup_open(
    state: State<'_, BackupState>,
    hosts: State<'_, HostsState>,
    snippets: State<'_, SnippetsState>,
    settings: State<'_, SettingsState>,
    path: PathBuf,
    passphrase: String,
) -> CommandResult<OpenedBackup> {
    let document =
        tauri::async_runtime::spawn_blocking(move || backup::read_from(&path, &passphrase))
            .await
            .map_err(std::io::Error::other)??;
    let local = local_document(&hosts, &snippets, &settings)?;
    let opened = OpenedBackup {
        token: format!("backup-{}", state.next.fetch_add(1, Ordering::Relaxed)),
        written_at: document.written_at,
        written_by: document.written_by.clone(),
        merge: restore::preview(&local, &document, RestoreMode::Merge),
        replace: restore::preview(&local, &document, RestoreMode::Replace),
    };
    let mut backups = state.opened.lock().unwrap_or_else(|p| p.into_inner());
    backups.clear();
    backups.insert(opened.token.clone(), document);
    Ok(opened)
}

/// Restores the opened Backup `token` in `mode` with the preview's answers,
/// writing the Host list, the Snippets and each changed settings section once.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn backup_restore(
    state: State<'_, BackupState>,
    hosts: State<'_, HostsState>,
    snippets: State<'_, SnippetsState>,
    settings: State<'_, SettingsState>,
    transfers: State<'_, TransfersState>,
    forwards: State<'_, ForwardsState>,
    connections: State<'_, ConnectionsState>,
    vault: State<'_, Vault>,
    history: State<'_, CommandHistory>,
    token: String,
    mode: RestoreMode,
    choices: RestoreChoices,
) -> CommandResult<()> {
    let backup = state
        .opened
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .remove(&token)
        .ok_or_else(CommandError::backup_not_open)?;
    let local = local_document(&hosts, &snippets, &settings)?;
    let data = restore::restore(&local, &backup, mode, &choices)
        .data()
        .map_err(BackupError::from)?;
    let removed = hosts.edit(|store| {
        let kept: HashSet<&HostId> = data.hosts.iter().map(|host| &host.id).collect();
        let removed: Vec<HostId> = store
            .list()
            .iter()
            .filter(|host| !kept.contains(&host.id))
            .map(|host| host.id.clone())
            .collect();
        store.replace_synced(data.groups, data.hosts)?;
        Ok(removed)
    })?;
    forget_deleted_hosts(&forwards, &connections, &vault, &history, removed);
    snippets.with(|store| Ok(store.replace_synced(data.snippets)?))?;
    let changes = settings.changes();
    settings.with(|store| {
        let sections = Portability::table().sections_to_write(
            store.sections(),
            &data.settings,
            &data.triggers,
        );
        for (section, value) in sections {
            store.set(&section, value.clone())?;
            apply_saved_section(&section, store, &transfers, &hosts);
            changes.publish(section, value, None);
        }
        Ok(())
    })
}

/// Forgets an opened Backup the user did not restore.
#[tauri::command]
pub fn backup_discard(state: State<'_, BackupState>, token: String) {
    state
        .opened
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .remove(&token);
}

impl From<BackupError> for CommandError {
    fn from(err: BackupError) -> Self {
        match err {
            BackupError::Io(err) => err.into(),
            BackupError::Container(err) => {
                let kind = match err {
                    ContainerError::NotABackup => "backupNotABackup",
                    ContainerError::NewerVersion => "backupNewerVersion",
                    ContainerError::Unsupported => "backupUnsupported",
                    ContainerError::TooLarge => "backupTooLarge",
                    ContainerError::WrongPassphraseOrDamaged => "backupWrongPassphrase",
                    ContainerError::PassphraseTooShort => "backupPassphraseTooShort",
                    ContainerError::Random(_) => "io",
                };
                CommandError::backup(kind, err)
            }
            BackupError::Document(DocumentError::NewerVersion) => {
                CommandError::backup("backupNewerVersion", DocumentError::NewerVersion)
            }
            BackupError::Document(DocumentError::Hosts(err)) => err.into(),
            BackupError::Document(DocumentError::Snippets(err)) => err.into(),
            BackupError::Document(err @ DocumentError::Corrupt(_)) => {
                CommandError::backup("backupNotABackup", err)
            }
        }
    }
}
