//! Port forward commands: the rules saved on a Host (HostStore) and starting
//! and stopping them (PortForwarder). State changes are pushed to each Window’s
//! channel registered with `forwards_watch`. An on-demand rule connects
//! later, when a program arrives; its questions go to a Window's channel
//! registered with `forwards_prompts`.

use sshastra_core::util::MutexExt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use super::watch::Watcher;
use sshastra_core::files::FsError;
use sshastra_core::forward::{
    listening_ports, Connector, ForwardDraft, ForwardEvent, ForwardId, PortDiscovery, PortForward,
    PortForwarder,
};
use sshastra_core::hosts::HostId;
use sshastra_core::ssh::{ConnectError, ConnectionManager};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State, WebviewWindow};

use super::connections::{connect_host, schedule_os_detection};
use super::hosts::HostsState;
use crate::error::{CommandError, CommandResult};
use crate::prompts::{ChannelPrompter, PromptEndpoint, PromptRequest};
use crate::windows;

/// The app's PortForwarder and the channel its state changes go to.
pub struct ForwardsState {
    pub forwarder: PortForwarder,
    watcher: Arc<Watcher<ForwardEvent>>,
    /// Where on-demand rules ask their questions, by Window label, the
    /// latest registered last.
    prompts: Arc<Mutex<Vec<(String, PromptEndpoint)>>>,
    /// The on-demand rules that start with the app have been started.
    on_demand_started: AtomicBool,
}

impl ForwardsState {
    pub(crate) fn new(_app: &AppHandle) -> Self {
        let watcher: Arc<Watcher<ForwardEvent>> = Arc::default();
        let sink = Arc::clone(&watcher);
        #[cfg(desktop)]
        let app = _app.clone();
        let forwarder = PortForwarder::with_listener(move |event| {
            sink.send(event);
            #[cfg(desktop)]
            crate::tray::forwards_changed(&app);
        });
        Self {
            forwarder,
            watcher,
            prompts: Arc::default(),
            on_demand_started: AtomicBool::new(false),
        }
    }

    pub(crate) fn unwatch(&self, label: &str) {
        self.watcher.unsubscribe(label);
        lock(&self.prompts).retain(|(window, _)| window != label);
    }

    /// Connects Host `host_id` for an on-demand rule when a program arrives,
    /// asking in Window `label` if it is still open, else the one that
    /// registered last.
    fn connector(&self, app: &AppHandle, host_id: &HostId, label: Option<String>) -> Connector {
        let (app, host_id, prompts) = (app.clone(), host_id.clone(), Arc::clone(&self.prompts));
        Arc::new(move || {
            let (app, host_id, prompts, label) = (
                app.clone(),
                host_id.clone(),
                Arc::clone(&prompts),
                label.clone(),
            );
            Box::pin(async move {
                let prompter = Arc::new(ChannelPrompter::routed(move || {
                    let routes = lock(&prompts);
                    routes
                        .iter()
                        .find(|(window, _)| Some(window) == label.as_ref())
                        .or_else(|| routes.last())
                        .map(|(_, endpoint)| endpoint.clone())
                }));
                let hosts = app.state::<HostsState>();
                // Read each time, so an edited Host is reached as it is now.
                let mut hops = hosts
                    .with(|store| Ok(store.jump_chain(&host_id)?))
                    .map_err(|e: CommandError| ConnectError::Unreachable(e.message().to_owned()))?;
                let host = hops.pop().expect("a jump chain ends with the Host itself");
                let connection = connect_host(&app, &hops, &host, prompter).await?;
                schedule_os_detection(&app, &host.id, &connection);
                Ok(connection)
            })
        })
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock_or_recover()
}

/// Sends the questions of this Window's on-demand connects to `on_prompt`
/// (replacing its earlier channel). The first Window to register also
/// starts every on-demand rule set to start with the app.
#[tauri::command]
pub async fn forwards_prompts(
    window: WebviewWindow,
    hosts: State<'_, HostsState>,
    forwards: State<'_, ForwardsState>,
    on_prompt: Channel<PromptRequest>,
) -> CommandResult<()> {
    let endpoint = PromptEndpoint {
        pending: windows::prompts(&window)?,
        channel: on_prompt,
    };
    {
        let mut routes = lock(&forwards.prompts);
        routes.retain(|(label, _)| label != window.label());
        routes.push((window.label().to_owned(), endpoint));
    }
    if forwards.on_demand_started.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    hosts.open_ssh().wait_for_startup().await;
    let rules = hosts.with(|store| {
        Ok(store
            .list()
            .iter()
            .flat_map(|host| {
                host.forwards
                    .iter()
                    .filter(|rule| rule.on_demand && rule.auto_start)
                    .map(|rule| (host.id.clone(), rule.clone()))
            })
            .collect::<Vec<_>>())
    })?;
    let app = window.app_handle();
    for (host_id, rule) in rules {
        let connect = forwards.connector(app, &host_id, None);
        // A rule that cannot listen is reported as failed on its row.
        let _ = forwards
            .forwarder
            .start_on_demand(connect, &host_id, &rule)
            .await;
    }
    Ok(())
}

/// Sends every later state change to `on_event` (replacing any earlier
/// channel for the same Window, e.g. after a reload) and returns the rules running or failed now.
#[tauri::command]
pub fn forwards_watch(
    window: WebviewWindow,
    forwards: State<'_, ForwardsState>,
    on_event: Channel<ForwardEvent>,
) -> Vec<ForwardEvent> {
    forwards
        .watcher
        .subscribe(window.label(), on_event, || forwards.forwarder.list())
}

/// Adds a rule to Host `host_id` (`id` omitted) or replaces its rule `id`.
/// A running rule keeps its old settings until restarted.
#[tauri::command]
pub fn forward_save(
    hosts: State<'_, HostsState>,
    host_id: HostId,
    id: Option<ForwardId>,
    draft: ForwardDraft,
) -> CommandResult<PortForward> {
    hosts.edit(|store| Ok(store.save_forward(&host_id, id, draft)?))
}

/// Stops and deletes Host `host_id`'s rule `id`.
#[tauri::command]
pub fn forward_delete(
    hosts: State<'_, HostsState>,
    forwards: State<'_, ForwardsState>,
    host_id: HostId,
    id: ForwardId,
) -> CommandResult<()> {
    hosts.edit(|store| Ok(store.delete_forward(&host_id, &id)?))?;
    forwards.forwarder.forget(&id);
    Ok(())
}

/// Starts Host `host_id`'s rule `id`, connecting first (through its Jump
/// hosts, also starting or restoring its rules) if needed; questions arrive on
/// `on_prompt` as for a Terminal. An on-demand rule only starts listening:
/// it connects when a program arrives, asking through `forwards_prompts`.
#[tauri::command]
pub async fn forward_start(
    hosts: State<'_, HostsState>,
    window: WebviewWindow,
    forwards: State<'_, ForwardsState>,
    host_id: HostId,
    id: ForwardId,
    on_prompt: Channel<PromptRequest>,
) -> CommandResult<()> {
    let app = window.app_handle();
    hosts.open_ssh().wait_for_startup().await;
    let hops = hosts.with(|store| {
        let hops = store.jump_chain(&host_id)?;
        let rule = hops
            .last()
            .and_then(|host| host.forwards.iter().find(|f| f.id == id))
            .cloned()
            .ok_or_else(|| sshastra_core::hosts::HostStoreError::ForwardNotFound(id.clone()))?;
        Ok((hops, rule))
    })?;
    let (mut hops, rule) = hops;
    if rule.on_demand {
        let connect = forwards.connector(app, &host_id, Some(window.label().to_owned()));
        return forwards
            .forwarder
            .start_on_demand(connect, &host_id, &rule)
            .await
            .map_err(CommandError::from);
    }
    let host = hops.pop().expect("a jump chain ends with the Host itself");
    let prompter = Arc::new(ChannelPrompter::new(windows::prompts(&window)?, on_prompt));
    let connection = connect_host(app, &hops, &host, prompter).await?;
    schedule_os_detection(app, &host.id, &connection);
    let start = hosts.with(|store| {
        let rule = store
            .get(&host_id)
            .and_then(|host| host.forwards.iter().find(|f| f.id == id))
            .ok_or_else(|| sshastra_core::hosts::HostStoreError::ForwardNotFound(id.clone()))?;
        Ok(forwards.forwarder.start(connection, &host_id, rule))
    })?;
    start.await.map_err(CommandError::from)
}

/// Stops rule `id` (and clears its error, if it failed).
#[tauri::command]
pub fn forward_stop(forwards: State<'_, ForwardsState>, id: ForwardId) {
    forwards.forwarder.stop(&id);
}

/// Probes the TCP ports Host `host_id` listens on, over its live Connection
/// (never connects: `notConnected`). The Port forwards tab calls it on a
/// fixed interval only while it is shown.
#[tauri::command]
pub async fn forwards_listening_ports(
    connections: State<'_, ConnectionManager>,
    host_id: HostId,
) -> CommandResult<PortDiscovery> {
    let connection = connections
        .live(&host_id)
        .await
        .ok_or(FsError::NotConnected)?;
    Ok(listening_ports(&connection).await?)
}
