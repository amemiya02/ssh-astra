//! Auto-upload commands: a local folder whose changes go to a File panel's
//! folder on its Host (`files::AutoUpload`), at most one per panel (the front
//! end's rule). Uploads join the app's TransferQueue on the Host's shared
//! session; a panel opened with sudo is refused. Each stops when the front
//! end says so (its panel closed, its Connection dropped), when it stops by
//! itself (reported on its channel), or when its Window goes away.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use sshastra_core::files::{
    AutoUpload, AutoUploadReport, QueueTarget, RemoteTransfer, TransferHost, AUTO_UPLOAD_DEBOUNCE,
};
use tauri::ipc::Channel;
use tauri::{AppHandle, State, WebviewWindow};

use super::files::live_sftp;
use super::transfers::TransfersState;
use crate::error::{CommandError, CommandResult};

/// The running auto-uploads by id, with the Window that started each.
#[derive(Default)]
pub struct AutoUploads {
    next: AtomicU64,
    running: Arc<Mutex<HashMap<u64, (String, AutoUpload)>>>,
}

impl AutoUploads {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<u64, (String, AutoUpload)>> {
        self.running.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Stops every auto-upload the Window started.
    pub(crate) fn unwatch(&self, label: &str) {
        self.lock().retain(|_, (window, _)| window != label);
    }
}

/// Starts uploading the changes made in the local folder `local_path` into
/// `remote_path` on `host`; `on_event` hears the counts after each batch and
/// why it stopped by itself. Returns its id for `auto_upload_stop`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn auto_upload_start(
    app: AppHandle,
    window: WebviewWindow,
    uploads: State<'_, AutoUploads>,
    transfers: State<'_, TransfersState>,
    host: TransferHost,
    local_path: PathBuf,
    remote_path: String,
    on_event: Channel<AutoUploadReport>,
) -> CommandResult<u64> {
    if host.elevated_fs.is_some() {
        return Err(CommandError::auto_upload_elevated());
    }
    let id = uploads.next.fetch_add(1, Ordering::Relaxed);
    let target = QueueTarget {
        queue: transfers.queue(),
        remote: RemoteTransfer {
            open: live_sftp(app.clone(), host.id.clone()),
            host,
        },
        local_root: local_path.clone(),
        remote_root: remote_path,
    };
    let running = Arc::clone(&uploads.running);
    let report = move |report: &AutoUploadReport| {
        let heard = on_event.send(report.clone()).is_ok();
        if !heard || report.stopped.is_some() {
            // Dropped on a task of its own: this runs inside the upload's task.
            let running = Arc::clone(&running);
            tauri::async_runtime::spawn(async move {
                running
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .remove(&id);
            });
        }
        heard
    };
    let upload = AutoUpload::start(&local_path, AUTO_UPLOAD_DEBOUNCE, Arc::new(target), report)?;
    uploads
        .lock()
        .insert(id, (window.label().to_owned(), upload));
    Ok(id)
}

/// Stops auto-upload `id`; one already stopped is ignored.
#[tauri::command]
pub fn auto_upload_stop(uploads: State<'_, AutoUploads>, id: u64) {
    uploads.lock().remove(&id);
}
