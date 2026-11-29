//! Command history IPC for saved Hosts. Only Shell integration can add entries.

use sshastra_core::hosts::{HostId, HostStoreError};
use sshastra_core::terminal::{CommandHistory, HistoryEntry, TerminalSettings};
use tauri::{AppHandle, Emitter, Manager, State};

use super::hosts::HostsState;
use super::settings::SettingsState;
use crate::error::CommandResult;

const HISTORY_CHANGED: &str = "command-history-changed";

pub(super) fn record(app: &AppHandle, host_id: &HostId, command: &str) {
    let changed = app.state::<HostsState>().with(|hosts| {
        // Quick connect keeps its ID when saved. Check the current saved Host
        // list, so that its existing Terminal can start recording at that point.
        app.state::<SettingsState>().with(|settings| {
            let settings: TerminalSettings = settings.section(TerminalSettings::SECTION);
            match app
                .state::<CommandHistory>()
                .record(&settings, hosts, host_id, command)
            {
                Ok(changed) => Ok(changed),
                Err(error) => {
                    log::warn!("Command history write failed: {:?}", error.kind());
                    Ok(false)
                }
            }
        })
    });
    if matches!(changed, Ok(true)) {
        let _ = app.emit(HISTORY_CHANGED, host_id);
    }
}

/// A saved Host's commands, most recently used first, without those past the retention period.
#[tauri::command]
pub fn command_history_list(
    hosts: State<'_, HostsState>,
    settings: State<'_, SettingsState>,
    history: State<'_, CommandHistory>,
    host_id: HostId,
) -> CommandResult<Vec<HistoryEntry>> {
    let terminal: TerminalSettings =
        settings.with(|settings| Ok(settings.section(TerminalSettings::SECTION)))?;
    hosts.with(|store| {
        store
            .get(&host_id)
            .ok_or_else(|| HostStoreError::NotFound(host_id.clone()))?;
        Ok(history.list(&terminal, &host_id)?)
    })
}

/// Forgets one command line of a saved Host's history.
#[tauri::command]
pub fn command_history_remove(
    app: AppHandle,
    hosts: State<'_, HostsState>,
    history: State<'_, CommandHistory>,
    host_id: HostId,
    command: String,
) -> CommandResult<()> {
    let removed = hosts.with(|store| {
        store
            .get(&host_id)
            .ok_or_else(|| HostStoreError::NotFound(host_id.clone()))?;
        Ok(history.remove(&host_id, &command)?)
    })?;
    if removed {
        let _ = app.emit(HISTORY_CHANGED, &host_id);
    }
    Ok(())
}

#[tauri::command]
pub fn command_history_clear(
    app: AppHandle,
    hosts: State<'_, HostsState>,
    history: State<'_, CommandHistory>,
    host_id: HostId,
) -> CommandResult<()> {
    hosts.with(|store| {
        store
            .get(&host_id)
            .ok_or_else(|| HostStoreError::NotFound(host_id.clone()))?;
        Ok(history.clear(&host_id)?)
    })?;
    let _ = app.emit(HISTORY_CHANGED, &host_id);
    Ok(())
}
