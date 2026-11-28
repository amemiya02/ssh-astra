//! Durable Terminals (ADR 0004): whether a Host can have them, for the Host
//! editor. A Terminal on a Host that cannot runs as an ordinary one, and the
//! reason is kept here (for this run of the app) until one succeeds.

use std::collections::HashMap;
use std::sync::Mutex;

use serde::Serialize;
use sshastra_core::hosts::HostId;
use sshastra_core::ssh::durable::{self, DurableUnavailable};
use sshastra_core::ssh::DurableStatus;
use tauri::State;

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
