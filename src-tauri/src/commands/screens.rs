//! Saved screens (screen history restore): the front end saves each
//! Terminal pane's serialized screen while it is idle and shows it again
//! after a restart. Stored by `terminal::ScreenSnapshots` in the app data
//! directory, never in privacy mode.

use serde::Deserialize;
use sshastra_core::terminal::{
    ScreenSnapshot, ScreenSnapshots, TerminalId, TerminalRegistry, TerminalSize,
};
use tauri::{State, WebviewWindow};

use super::settings::SettingsState;
use super::terminal::with_terminal;
use crate::error::CommandResult;

/// The settings section that turns privacy mode on (`privacy-mode.ts`).
const PRIVACY_MODE: &str = "privacyMode";

/// A screen the front end hands over to save.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedScreen {
    size: TerminalSize,
    offset: u64,
    screen: String,
    #[serde(default)]
    view: serde_json::Value,
}

/// Saves `pane_id`'s screen. `terminal_id` is the Terminal it shows, if
/// open; when that is a Durable Terminal (`durable`), the screen is saved
/// only with the raw offset its output goes on from, so a restarted app
/// repeats and loses nothing. Returns whether it was saved.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // Tauri injects each managed state as an argument.
pub async fn screen_snapshot_save(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    settings: State<'_, SettingsState>,
    snapshots: State<'_, std::sync::Arc<ScreenSnapshots>>,
    pane_id: String,
    terminal_id: Option<TerminalId>,
    durable: bool,
    snapshot: SavedScreen,
) -> CommandResult<bool> {
    let private = settings
        .with(
            |store| Ok(store.sections().get(PRIVACY_MODE) == Some(&serde_json::Value::Bool(true))),
        )
        .unwrap_or(true);
    if private {
        return Ok(false);
    }
    let resume = match terminal_id {
        Some(id) => with_terminal(&window, id, || {
            Ok(registry.durable_resume_at(id, snapshot.offset)?)
        })?,
        None => None,
    };
    if durable && resume.is_none() {
        return Ok(false);
    }
    let snapshot = ScreenSnapshot {
        size: snapshot.size,
        offset: snapshot.offset,
        screen: snapshot.screen,
        durable: resume,
        view: snapshot.view,
    };
    let snapshots = std::sync::Arc::clone(&snapshots);
    tauri::async_runtime::spawn_blocking(move || snapshots.save(&pane_id, &snapshot))
        .await
        .map_err(std::io::Error::other)??;
    Ok(true)
}

/// `pane_id`'s saved screen, if there is one.
#[tauri::command]
pub async fn screen_snapshot_load(
    snapshots: State<'_, std::sync::Arc<ScreenSnapshots>>,
    pane_id: String,
) -> CommandResult<Option<ScreenSnapshot>> {
    let snapshots = std::sync::Arc::clone(&snapshots);
    Ok(
        tauri::async_runtime::spawn_blocking(move || snapshots.load(&pane_id))
            .await
            .map_err(std::io::Error::other)?,
    )
}

/// Deletes the saved screens of panes that closed.
#[tauri::command]
pub fn screen_snapshots_delete(
    snapshots: State<'_, std::sync::Arc<ScreenSnapshots>>,
    pane_ids: Vec<String>,
) -> CommandResult<()> {
    for pane in &pane_ids {
        snapshots.delete(pane)?;
    }
    Ok(())
}

/// At startup: deletes every saved screen but those of the panes the
/// restored Windows show.
#[tauri::command]
pub fn screen_snapshots_retain(
    snapshots: State<'_, std::sync::Arc<ScreenSnapshots>>,
    pane_ids: Vec<String>,
) -> CommandResult<()> {
    Ok(snapshots.retain(pane_ids.iter().map(String::as_str))?)
}

/// Deletes every saved screen (screen history restore turned off).
#[tauri::command]
pub fn screen_snapshots_clear(
    snapshots: State<'_, std::sync::Arc<ScreenSnapshots>>,
) -> CommandResult<()> {
    Ok(snapshots.clear()?)
}
