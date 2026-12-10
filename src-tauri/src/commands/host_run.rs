//! A single-step Snippet sent to several Hosts: the command runs on each
//! Host's Connection (no Terminal, `sshastra_core::ssh::host_run`), and each
//! Host's progress and outcome go to the run's Channel. Connects go through
//! [`connect_host`], prompts included. Only the front end's Snippet runner
//! calls this; agent access has no way to it.

use sshastra_core::util::MutexExt;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sshastra_core::hosts::{Host, HostId};
use sshastra_core::ssh::host_run::{
    run_on_hosts, HostRunError, HostRunEvent, HostRunLimits, HostRunOutcome, HostRunStop,
    HostRunTarget,
};
use sshastra_core::ssh::{Connection, Prompter};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State, WebviewWindow};

use super::connections::{connect_host, schedule_os_detection};
use super::hosts::HostsState;
use crate::error::{CommandError, CommandResult};
use crate::prompts::{ChannelPrompter, PromptRequest};
use crate::windows;

/// The runs going on, by the id the front end gave each, so they can be stopped.
#[derive(Default)]
pub struct HostRuns(Mutex<HashMap<String, Arc<HostRunStop>>>);

impl HostRuns {
    fn with<T>(&self, f: impl FnOnce(&mut HashMap<String, Arc<HostRunStop>>) -> T) -> T {
        f(&mut self.0.lock_or_recover())
    }
}

/// Forgets a run once it returns.
struct Registered<'a> {
    runs: &'a HostRuns,
    id: String,
}

impl Drop for Registered<'_> {
    fn drop(&mut self) {
        self.runs.with(|runs| runs.remove(&self.id));
    }
}

/// One Host of a run and its command (with that Host's own values filled in).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostCommand {
    host_id: HostId,
    command: String,
}

/// One Host's progress on the run's Channel; `finished` and `failed` are its last message.
#[derive(Clone, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum HostRunMessage {
    Connecting {
        host_id: HostId,
    },
    Running {
        host_id: HostId,
    },
    Finished {
        host_id: HostId,
        exit_code: u32,
        stdout: String,
        stderr: String,
    },
    /// `error.kind` is `stopped` for a Host the run stopped (or never reached).
    Failed {
        host_id: HostId,
        error: CommandError,
    },
}

fn message(host_id: HostId, event: HostRunEvent<CommandError>) -> HostRunMessage {
    match event {
        HostRunEvent::Connecting => HostRunMessage::Connecting { host_id },
        HostRunEvent::Running => HostRunMessage::Running { host_id },
        HostRunEvent::Finished(HostRunOutcome::Exited(output)) => HostRunMessage::Finished {
            host_id,
            exit_code: output.status,
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        },
        HostRunEvent::Finished(HostRunOutcome::Failed(error)) => HostRunMessage::Failed {
            host_id,
            error: match error {
                HostRunError::Connect(error) => error,
                HostRunError::Exec(error) => error.into(),
                HostRunError::Stopped => sshastra_core::ssh::ExecError::Stopped.into(),
            },
        },
    }
}

async fn connect_route(
    app: &AppHandle,
    route: CommandResult<Vec<Host>>,
    prompter: Arc<dyn Prompter>,
) -> CommandResult<Arc<Connection>> {
    let hops = route?;
    let (host, jumps) = hops
        .split_last()
        .expect("a jump chain ends with the Host itself");
    let connection = connect_host(app, jumps, host, prompter).await?;
    schedule_os_detection(app, &host.id, &connection);
    Ok(connection)
}

/// Runs each target's command on its Host (through its Jump hosts),
/// a few at a time, each within `timeout_seconds` (kept between 1 s and an
/// hour). Every Host's progress and outcome go to `on_event`; connect
/// questions to `on_prompt`. Returns once every Host finished or the run was
/// stopped with `host_run_stop`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn host_run_start(
    window: WebviewWindow,
    hosts: State<'_, HostsState>,
    runs: State<'_, HostRuns>,
    run_id: String,
    targets: Vec<HostCommand>,
    timeout_seconds: u64,
    on_event: Channel<HostRunMessage>,
    on_prompt: Channel<PromptRequest>,
) -> CommandResult<()> {
    let app = window.app_handle().clone();
    let prompter: Arc<dyn Prompter> =
        Arc::new(ChannelPrompter::new(windows::prompts(&window)?, on_prompt));
    let stop = Arc::new(HostRunStop::new());
    runs.with(|runs| runs.insert(run_id.clone(), Arc::clone(&stop)));
    let _registered = Registered {
        runs: &runs,
        id: run_id,
    };
    hosts.open_ssh().wait_for_startup().await;
    let host_ids: Vec<HostId> = targets
        .iter()
        .map(|target| target.host_id.clone())
        .collect();
    let routes: Vec<_> = targets
        .into_iter()
        .map(|target| HostRunTarget {
            host: hosts.with(|store| Ok(store.jump_chain(&target.host_id)?)),
            command: target.command,
        })
        .collect();
    let limits = HostRunLimits::new(Duration::from_secs(timeout_seconds));
    run_on_hosts(
        &routes,
        limits,
        |route: &CommandResult<Vec<Host>>| {
            let (app, route, prompter) = (app.clone(), route.clone(), Arc::clone(&prompter));
            async move { connect_route(&app, route, prompter).await }
        },
        &stop,
        |index, event| {
            let _ = on_event.send(message(host_ids[index].clone(), event));
        },
    )
    .await;
    Ok(())
}

/// Stops run `run_id`: Hosts not reached yet are skipped, the rest end now.
#[tauri::command]
pub fn host_run_stop(runs: State<'_, HostRuns>, run_id: String) {
    if let Some(stop) = runs.with(|runs| runs.get(&run_id).cloned()) {
        stop.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sshastra_core::ssh::{ExecError, ExecOutput};

    fn wire(event: HostRunEvent<CommandError>) -> serde_json::Value {
        serde_json::to_value(message(HostId::from("web".to_owned()), event)).unwrap()
    }

    #[test]
    fn a_finished_host_sends_its_exit_code_and_output_as_text() {
        let json = wire(HostRunEvent::Finished(HostRunOutcome::Exited(ExecOutput {
            stdout: b"up\n".to_vec(),
            stderr: vec![0xff, b'!'],
            status: 2,
        })));
        assert_eq!(
            json,
            serde_json::json!({
                "type": "finished", "hostId": "web", "exitCode": 2, "stdout": "up\n", "stderr": "\u{fffd}!",
            })
        );
    }

    #[test]
    fn a_failed_host_sends_a_command_error_with_a_kind() {
        let timed_out = wire(HostRunEvent::Finished(HostRunOutcome::Failed(
            HostRunError::Exec(ExecError::TimedOut),
        )));
        assert_eq!(timed_out["type"], "failed");
        assert_eq!(timed_out["error"]["kind"], "commandTimedOut");

        let stopped = wire(HostRunEvent::Finished(HostRunOutcome::Failed(
            HostRunError::Stopped,
        )));
        assert_eq!(stopped["error"]["kind"], "stopped");
    }
}
