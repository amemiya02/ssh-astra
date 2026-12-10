//! Transfer commands: the app's one TransferQueue. Remote endpoints go
//! over a Host's live Connection (never connecting), on its shared SFTP
//! session (`ConnectionManager::live_sftp`), not the File panel's, so
//! browsing is not stuck behind a big file.
//! Every change is pushed to the single channel registered with
//! `transfers_watch`.

use sshastra_core::util::MutexExt;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

mod batches;
use batches::{Summary, TransferBatches};

use super::watch::Watcher;
use sshastra_core::files::{
    self, AfterQueue, ConflictAnswer, DiskBrowser, DiskFs, FolderEntry, FsError, FsRegistry,
    OpenRemote, QueueMove, RemoteTransfer, SyncDirection, SyncReport, Transfer, TransferHost,
    TransferId, TransferQueue, TransferSettings,
};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, EventTarget, Manager, State, WebviewWindow};

use crate::error::{CommandError, CommandResult};
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
use crate::transfer_activity::Activity;

use super::files::{elevated_session, live_sftp};
use super::notifications::{show_in_background, show_now, NotificationLocale};

/// The event every Window gets when the action after the queue changes (its payload, or
/// `null` once it ran or was cleared).
const AFTER_QUEUE_CHANGED: &str = "transfers-after-queue";
/// The event the active Window gets when the queue finished with [`AfterQueue::Quit`] set.
const QUEUE_QUIT: &str = "transfers-queue-quit";
use super::settings::SettingsState;

/// The TransferQueue and the channel its changes go to.
pub struct TransfersState {
    queue: TransferQueue,
    watcher: Arc<Watcher<Transfer>>,
    batches: Arc<TransferBatches>,
    system_locale: Mutex<NotificationLocale>,
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    pub(crate) activity: Arc<Activity>,
}

impl TransfersState {
    pub(crate) fn new(app: &AppHandle) -> Self {
        let watcher: Arc<Watcher<Transfer>> = Arc::default();
        let sink = Arc::clone(&watcher);
        #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
        let activity = Activity::start(app);
        #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
        let observe = Arc::clone(&activity);
        let batches = Arc::new(TransferBatches::default());
        let finish = Arc::clone(&batches);
        let handle = app.clone();
        let queue = TransferQueue::new(Arc::new(DiskFs), move |transfer| {
            #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
            observe.changed(transfer);
            sink.send(transfer.clone());
            if let Some(summary) = finish.changed(transfer) {
                notify_batch(&handle, summary);
            }
        });
        let handle = app.clone();
        queue.on_after_queue(move |action| after_queue(&handle, action));
        Self {
            queue,
            watcher,
            batches,
            system_locale: Mutex::default(),
            #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
            activity,
        }
    }

    pub(crate) fn system_locale(&self) -> NotificationLocale {
        *self.system_locale.lock_or_recover()
    }

    pub(crate) fn unwatch(&self, label: &str) {
        self.watcher.unsubscribe(label);
    }

    /// Queues one batch: what `start` enqueues on the queue handle it gets.
    fn enqueue(
        &self,
        app: &AppHandle,
        start: impl FnOnce(&TransferQueue) -> Vec<TransferId>,
    ) -> Vec<TransferId> {
        self.enqueue_batch(app, self.queue.batch(), start)
    }

    fn enqueue_batch(
        &self,
        app: &AppHandle,
        batch: TransferQueue,
        start: impl FnOnce(&TransferQueue) -> Vec<TransferId>,
    ) -> Vec<TransferId> {
        let (ids, summary) = self.batches.track(|| start(&batch));
        if let Some(summary) = summary {
            notify_batch(app, summary);
        }
        ids
    }

    pub fn queue(&self) -> TransferQueue {
        self.queue.clone()
    }

    /// Applies the `transfers` settings section.
    pub fn apply(&self, settings: &TransferSettings) {
        #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
        self.activity.set_prevent_sleep(settings.prevent_sleep);
        self.queue.set_concurrency(settings.concurrency());
        self.queue.set_speed_limit(settings.speed_limit);
        self.queue.set_pack_folders(settings.pack_folders);
        self.queue.set_keep_metadata(settings.keep_metadata);
        self.queue.set_skip_identical(settings.skip_identical);
        self.queue.set_upload_exclude(&settings.upload_exclude);
        self.queue
            .set_conflict_default(settings.conflict_answer.action());
    }
}

/// Runs the action set to follow the queue, which it just finished.
fn after_queue(app: &AppHandle, action: AfterQueue) {
    if let Err(error) = app.emit(AFTER_QUEUE_CHANGED, None::<AfterQueue>) {
        log::warn!("could not report the action after the transfer queue: {error}");
    }
    match action {
        AfterQueue::Notify => {
            let (title, body) = NotificationLocale::current(app).transfer_queue_done();
            if let Some(window) = crate::windows::active(app) {
                show_now(window, title, body);
            }
        }
        AfterQueue::Quit => {
            if let Some(window) = crate::windows::show_active(app) {
                if let Err(error) =
                    app.emit_to(EventTarget::webview_window(window.label()), QUEUE_QUIT, ())
                {
                    log::warn!("could not ask to quit after the transfer queue: {error}");
                }
            }
        }
    }
}

fn notify_batch(app: &AppHandle, summary: Summary) {
    if cfg!(feature = "e2e") {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let (enabled, threshold) = app
            .state::<SettingsState>()
            .with(|store| {
                let notifications = store.sections().get("notifications");
                Ok((
                    notifications
                        .and_then(|value| value["transfers"].as_bool())
                        .unwrap_or(true),
                    notifications.map_or(0, batches::threshold),
                ))
            })
            .unwrap_or((true, 0));
        if enabled && summary.worth_notifying(threshold) {
            let locale = NotificationLocale::current(&app);
            let (title, body) =
                locale.transfer_batch(summary.completed, summary.failed, summary.cancelled);
            if let Some(window) = crate::windows::active(&app) {
                show_in_background(window, title, body);
            }
        }
    });
}

/// Sends every later change to `on_event` (replacing that Window’s earlier channel,
/// e.g. after a reload) and returns every transfer now.
#[tauri::command]
pub fn transfers_watch(
    window: WebviewWindow,
    transfers: State<'_, TransfersState>,
    on_event: Channel<Transfer>,
    system_locale: NotificationLocale,
) -> Vec<Transfer> {
    *transfers.system_locale.lock().unwrap() = system_locale;
    transfers
        .watcher
        .subscribe(window.label(), on_event, || transfers.queue.list())
}

/// What a transfer endpoint runs on: the elevated File panel session it
/// names (ADR 0005), so what the panel shows is what moves; otherwise the
/// Host's shared session. A claimed session that is not an open elevated one
/// is dropped from the endpoint.
fn remote_opener(app: &AppHandle, host: &mut TransferHost) -> OpenRemote {
    match host.elevated_fs {
        Some(id) if app.state::<FsRegistry>().elevated(id).is_some() => {
            elevated_session(app.clone(), id)
        }
        _ => {
            host.elevated_fs = None;
            live_sftp(app.clone(), host.id.clone())
        }
    }
}

/// Queues uploading each local file or folder in `paths` into the remote
/// directory `remote_dir` on `host`.
#[tauri::command]
pub async fn transfers_upload(
    app: AppHandle,
    transfers: State<'_, TransfersState>,
    mut host: TransferHost,
    paths: Vec<PathBuf>,
    remote_dir: String,
) -> Result<Vec<TransferId>, ()> {
    let open = remote_opener(&app, &mut host);
    let target = RemoteTransfer { host, open };
    Ok(transfers.enqueue(&app, |batch| {
        paths
            .into_iter()
            .map(|path| batch.upload_to(target.clone(), path, remote_dir.clone()))
            .collect()
    }))
}

/// Queues downloading each remote file or folder in `paths` (absolute) on
/// `host` into the local directory `local_dir`.
#[tauri::command]
pub async fn transfers_download(
    app: AppHandle,
    transfers: State<'_, TransfersState>,
    mut host: TransferHost,
    paths: Vec<String>,
    local_dir: PathBuf,
) -> Result<Vec<TransferId>, ()> {
    let open = remote_opener(&app, &mut host);
    let source = RemoteTransfer { host, open };
    Ok(transfers.enqueue(&app, |batch| {
        paths
            .into_iter()
            .map(|path| batch.download_from(source.clone(), path, local_dir.clone()))
            .collect()
    }))
}

/// A staged drag out (ADR 0008): its folder and the downloads filling it.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedDragOut {
    id: files::DragStageId,
    transfers: Vec<TransferId>,
}

/// Queues downloading each remote file or folder in `paths` (absolute) on
/// `host` into a new staging folder of this run, for a system drag once
/// they are done (`files_drag_out_staged`).
#[tauri::command]
pub async fn files_drag_out_stage(
    app: AppHandle,
    transfers: State<'_, TransfersState>,
    staging: State<'_, files::DragStaging>,
    mut host: TransferHost,
    paths: Vec<String>,
) -> CommandResult<StagedDragOut> {
    let (id, folder) = staging
        .create()
        .map_err(|error| FsError::Io(error.to_string()))?;
    let open = remote_opener(&app, &mut host);
    let source = RemoteTransfer { host, open };
    let transfers = transfers.enqueue(&app, |batch| {
        paths
            .into_iter()
            .map(|path| batch.download_from(source.clone(), path, folder.clone()))
            .collect()
    });
    Ok(StagedDragOut { id, transfers })
}

/// Drags what the staged drag `id` holds out of `window`, while the press
/// that asked for it is still held; `true` once a target took a copy.
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
#[tauri::command]
pub async fn files_drag_out_staged(
    window: WebviewWindow,
    staging: State<'_, files::DragStaging>,
    id: files::DragStageId,
) -> CommandResult<bool> {
    let items = staging.items(id).ok_or_else(CommandError::not_open)?;
    if items.is_empty() {
        return Ok(false);
    }
    crate::file_drag::start_files(window, items).await
}

/// Deletes the staged drag `id` and its files.
#[tauri::command]
pub fn files_drag_out_discard(staging: State<'_, files::DragStaging>, id: files::DragStageId) {
    staging.discard(id);
}

/// Syncs the checked `entries` of a comparison of the local folder
/// `local_path` with the remote folder `remote_path` on `host`
/// (`files::plan_sync`): deletes first (only with `delete`, which the user
/// confirmed), then every copy as one batch whose conflicts the direction
/// settles.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn transfers_sync_folders(
    app: AppHandle,
    transfers: State<'_, TransfersState>,
    mut host: TransferHost,
    local_path: PathBuf,
    remote_path: String,
    entries: Vec<FolderEntry>,
    direction: SyncDirection,
    delete: bool,
) -> CommandResult<SyncReport> {
    let plan = files::plan_sync(&entries, direction, delete).map_err(CommandError::from)?;
    let open = remote_opener(&app, &mut host);
    let remote = RemoteTransfer { host, open };
    let home = app
        .path()
        .home_dir()
        .map_err(|e| CommandError::from(FsError::Io(e.to_string())))?;
    let mut report = files::remove_planned(
        &plan,
        &remote,
        &local_path,
        &remote_path,
        &DiskBrowser::new(home),
    )
    .await;
    let batch = transfers.queue.batch_answering(direction.conflict_action());
    report.queued = transfers.enqueue_batch(&app, batch, |batch| {
        files::queue_planned(batch, &plan, &remote, &local_path, &remote_path)
    });
    Ok(report)
}

/// Queues copying each source path into a directory on another Host.
#[tauri::command]
pub async fn transfers_copy_remote(
    app: AppHandle,
    transfers: State<'_, TransfersState>,
    mut source: TransferHost,
    paths: Vec<String>,
    mut target: TransferHost,
    remote_dir: String,
) -> Result<Vec<TransferId>, ()> {
    let source = RemoteTransfer {
        open: remote_opener(&app, &mut source),
        host: source,
    };
    let target = RemoteTransfer {
        open: remote_opener(&app, &mut target),
        host: target,
    };
    Ok(transfers.enqueue(&app, |batch| {
        paths
            .into_iter()
            .map(|path| batch.copy_remote(source.clone(), path, target.clone(), remote_dir.clone()))
            .collect()
    }))
}

#[tauri::command]
pub fn transfer_cancel(transfers: State<'_, TransfersState>, id: TransferId) {
    transfers.queue.cancel(id);
}

#[tauri::command]
pub fn transfer_pause(transfers: State<'_, TransfersState>, id: TransferId) {
    transfers.queue.pause(id);
}

#[tauri::command]
pub fn transfer_resume(transfers: State<'_, TransfersState>, id: TransferId) {
    transfers.queue.resume(id);
}

#[tauri::command]
pub fn transfer_retry(transfers: State<'_, TransfersState>, id: TransferId) {
    transfers.queue.retry(id);
}

/// Answers a transfer's question about a file that already exists.
#[tauri::command]
pub fn transfer_move(transfers: State<'_, TransfersState>, id: TransferId, to: QueueMove) {
    transfers.queue.move_queued(id, to);
}

/// The action to take once every transfer is finished, if one is set.
#[tauri::command]
pub fn transfers_after_queue(transfers: State<'_, TransfersState>) -> Option<AfterQueue> {
    transfers.queue.after_queue()
}

/// Sets (or with `null` clears) the one-time action to take once every transfer is
/// finished, tells every Window, and returns it: `null` when nothing is unfinished.
#[tauri::command]
pub fn transfers_after_queue_set(
    app: AppHandle,
    transfers: State<'_, TransfersState>,
    action: Option<AfterQueue>,
) -> Option<AfterQueue> {
    let set = transfers.queue.set_after_queue(action);
    if let Err(error) = app.emit(AFTER_QUEUE_CHANGED, set) {
        log::warn!("could not report the action after the transfer queue: {error}");
    }
    set
}

#[tauri::command]
pub fn transfer_answer(
    transfers: State<'_, TransfersState>,
    id: TransferId,
    answer: ConflictAnswer,
) {
    transfers.queue.answer(id, answer);
}

/// Forgets finished transfers.
#[tauri::command]
pub fn transfers_remove(transfers: State<'_, TransfersState>, ids: Vec<TransferId>) {
    transfers.queue.remove(&ids);
}

/// Reveals a completed download through the native file manager.
#[tauri::command]
pub async fn transfer_reveal_download(
    transfers: State<'_, TransfersState>,
    id: TransferId,
) -> CommandResult<()> {
    let path = transfers.queue.completed_download_path(id).ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "the completed download is unavailable",
        )
    })?;
    tauri::async_runtime::spawn_blocking(move || tauri_plugin_opener::reveal_item_in_dir(path))
        .await
        .map_err(std::io::Error::other)?
        .map_err(std::io::Error::other)?;
    Ok(())
}
