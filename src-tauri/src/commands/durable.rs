//! Durable Terminals (ADR 0004): whether a Host can have them, for the Host
//! editor, and the Host menu's management of what runs and lies on a Host
//! (the Durable Terminal list and "Clear app files on this Host"). A
//! Terminal on a Host that cannot be durable runs as an ordinary one, and
//! the reason is kept here (for this run of the app) until one succeeds.
//!
//! Agent access has none of these (ADR 0004).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use sshastra_core::hosts::HostId;
use sshastra_core::ssh::durable::{self, DurableId, DurableUnavailable, HostFiles, RunningDurable};
use sshastra_core::ssh::{Connection, DurableStatus};
use tauri::ipc::Channel;
use tauri::{Manager, State, WebviewWindow};

use super::connections::HostRoute;
use crate::error::CommandResult;
use crate::prompts::{ChannelPrompter, PromptRequest};
use crate::windows;

#[derive(Default)]
pub struct DurableSupportState(Mutex<HashMap<HostId, DurableUnavailable>>);

impl DurableSupportState {
    /// Records how a Terminal asked to be durable on `host` turned out.
    pub fn record(&self, host: &HostId, status: &DurableStatus) {
        let mut reasons = self.0.lock().unwrap_or_else(|e| e.into_inner());
        match status {
            DurableStatus::Durable(_) => reasons.remove(host),
            DurableStatus::Unavailable(reason) => reasons.insert(host.clone(), reason.clone()),
        };
    }

    fn reason(&self, host: &HostId) -> Option<DurableUnavailable> {
        let reasons = self.0.lock().unwrap_or_else(|e| e.into_inner());
        reasons.get(host).cloned()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DurableSupport {
    /// This build carries the helper.
    included: bool,
    /// Why the last Terminal asked to be durable on this Host was not.
    unavailable: Option<DurableUnavailable>,
}

#[tauri::command]
pub fn durable_terminal_support(
    state: State<'_, DurableSupportState>,
    host_id: Option<HostId>,
) -> DurableSupport {
    DurableSupport {
        included: durable::helper_included(),
        unavailable: host_id.and_then(|id| state.reason(&id)),
    }
}

/// Connects to saved Host `host_id` (sharing its Connection if one is
/// open); questions arrive on `on_prompt`.
async fn connect(
    window: &WebviewWindow,
    host_id: &HostId,
    on_prompt: Channel<PromptRequest>,
) -> CommandResult<Arc<Connection>> {
    let app = window.app_handle();
    let route = HostRoute::lookup(app, host_id).await?;
    let prompter = Arc::new(ChannelPrompter::new(windows::prompts(window)?, on_prompt));
    Ok(route.connect(app, prompter, None).await?)
}

/// The Durable Terminals running on Host `host_id`.
#[tauri::command]
pub async fn durable_terminals_list(
    window: WebviewWindow,
    host_id: HostId,
    on_prompt: Channel<PromptRequest>,
) -> CommandResult<Vec<RunningDurable>> {
    let connection = connect(&window, &host_id, on_prompt).await?;
    Ok(durable::list(&connection).await?)
}

/// Ends Durable Terminal `id` on Host `host_id`.
#[tauri::command]
pub async fn durable_terminal_end(
    window: WebviewWindow,
    host_id: HostId,
    id: DurableId,
    on_prompt: Channel<PromptRequest>,
) -> CommandResult<()> {
    let connection = connect(&window, &host_id, on_prompt).await?;
    Ok(durable::end(&connection, &id).await?)
}

/// What SSH Astra keeps on Host `host_id` (`~/.sshastra`).
#[tauri::command]
pub async fn durable_host_files(
    window: WebviewWindow,
    host_id: HostId,
    on_prompt: Channel<PromptRequest>,
) -> CommandResult<HostFiles> {
    let connection = connect(&window, &host_id, on_prompt).await?;
    Ok(durable::host_files(&connection).await?)
}

/// Ends every Durable Terminal on Host `host_id` and removes `~/.sshastra`.
#[tauri::command]
pub async fn durable_host_files_clear(
    window: WebviewWindow,
    host_id: HostId,
    on_prompt: Channel<PromptRequest>,
) -> CommandResult<()> {
    let connection = connect(&window, &host_id, on_prompt).await?;
    Ok(durable::clear(&connection).await?)
}
