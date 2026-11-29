//! File panel commands: an SFTP session per File panel, over the Host's
//! existing Connection or a connection opened by the SFTP workspace.

use std::future::Future;
use std::sync::Arc;

use sshastra_core::edit::Opener;
use sshastra_core::files::{
    self, DiskBrowser, DiskFs, FolderComparison, FsCapabilities, FsError, FsId, FsRegistry,
    FsResult, HostFiles, Listing, NameSearchMode, NameSearchResult, OpenRemote, PermissionChange,
    ProbedPath, RemoteFs, SftpFs,
};
use sshastra_core::hosts::HostId;
use sshastra_core::ssh::ConnectionManager;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tokio::sync::oneshot;

use crate::prompts::{ChannelPrompter, PromptRequest};
use crate::windows;

use super::connections::{schedule_os_detection, HostRoute};
use super::edit::SystemOpener;
use super::transfers::TransfersState;

use crate::error::{CommandError, CommandResult};

/// Opens an SFTP session on `host_id`'s live Connection, or Limited file
/// access where the server has no SFTP. Fails with `notConnected` if the
/// Host has none.
#[tauri::command]
pub async fn files_open(
    window: WebviewWindow,
    connections: State<'_, ConnectionManager>,
    registry: State<'_, FsRegistry>,
    host_id: HostId,
) -> CommandResult<FsId> {
    let fs = connections.open_files(&host_id).await?;
    track_remote_files(&window, &registry, fs)
}

/// Opens an Elevated file access session (ADR 0005) on `host_id`'s live
/// Connection: the Host's `sftp-server` under `sudo`, asking for sudo's
/// password on `on_prompt` when it wants one. Never connects
/// (`notConnected`); fails with `sudoUnavailable`, `sftpServerNotFound`,
/// `sudoPasswordIncorrect`, `sudoRefused`, `sudoTimedOut` or `cancelled`.
/// The session belongs to this File panel alone.
#[tauri::command]
pub async fn files_open_elevated(
    window: WebviewWindow,
    connections: State<'_, ConnectionManager>,
    registry: State<'_, FsRegistry>,
    host_id: HostId,
    on_prompt: Channel<PromptRequest>,
) -> CommandResult<FsId> {
    let connection = connections
        .live(&host_id)
        .await
        .ok_or(FsError::NotConnected)?;
    let prompter = ChannelPrompter::new(windows::prompts(&window)?, on_prompt);
    let fs = connection.open_elevated_sftp(&prompter).await?;
    let source = Arc::new(fs);
    let remote = Arc::downgrade(&source);
    track_files(
        &window,
        &registry,
        registry.insert_elevated(source),
        Some(remote),
    )
}

/// The panel's elevated session `id`, looked up anew on every call, for the
/// transfers and remote edits it starts: `notConnected` once it closed.
pub fn elevated_session(app: AppHandle, id: FsId) -> OpenRemote {
    Arc::new(move || {
        let app = app.clone();
        Box::pin(async move {
            app.state::<FsRegistry>()
                .elevated(id)
                .ok_or(FsError::NotConnected)
        })
    })
}

/// Opens the workspace's own SFTP session. It holds the connection without a terminal.
#[tauri::command]
pub async fn files_connect(
    window: WebviewWindow,
    registry: State<'_, FsRegistry>,
    host_id: HostId,
    on_prompt: Channel<PromptRequest>,
) -> CommandResult<FsId> {
    let app = window.app_handle();
    let route = HostRoute::lookup(app, &host_id).await?;
    let prompter = Arc::new(ChannelPrompter::new(windows::prompts(&window)?, on_prompt));
    let connection = route.connect(app, prompter, None).await?;
    let fs = connection.open_files().await?;
    schedule_os_detection(app, &host_id, &connection);
    track_remote_files(&window, &registry, fs)
}

#[tauri::command]
pub fn files_local_open(
    window: WebviewWindow,
    registry: State<'_, FsRegistry>,
) -> CommandResult<FsId> {
    let home = window
        .path()
        .home_dir()
        .map_err(|e| FsError::Io(e.to_string()))?;
    track_files(
        &window,
        &registry,
        registry.insert(Arc::new(DiskBrowser::new(home))),
        None,
    )
}

#[cfg(any(windows, target_os = "macos"))]
#[tauri::command]
pub fn files_cancel_drag_exit(window: WebviewWindow, gesture: u64) {
    let _ = windows::with_resources(&window, |resources| resources.file_drag_watch.stop(gesture));
}

#[cfg(any(windows, target_os = "macos"))]
#[tauri::command]
pub async fn files_drag_out(
    window: WebviewWindow,
    gesture: u64,
    file: crate::file_drag::FilePromise,
    on_start: Channel<()>,
) -> CommandResult<bool> {
    use crate::file_drag;

    let (stop, stopped) = oneshot::channel();
    if !windows::with_resources(&window, |resources| {
        resources.file_drag_watch.start(gesture, stop)
    })? {
        return Ok(false);
    }

    // Retain the same web gesture through the native boundary and setup. A cancel
    // during setup prevents the platform from claiming this handoff.
    let result = async {
        let native_gesture = tokio::select! {
            biased;
            _ = stopped => None,
            outside = file_drag::wait_for_exit(window.clone()) => outside,
        };
        let Some(native_gesture) = native_gesture else {
            return Ok(false);
        };
        let source = windows::with_resources(&window, |resources| {
            resources.files.get(&file.id)?.as_ref()?.upgrade()
        })?
        .ok_or_else(CommandError::not_open)?;
        let handoff = file_drag::Handoff {
            web_gesture: gesture,
            native_gesture,
            on_start,
        };
        file_drag::start(window.clone(), file, source, handoff).await
    }
    .await;
    let _ = windows::with_resources(&window, |resources| resources.file_drag_watch.stop(gesture));
    result
}

#[tauri::command]
pub async fn files_local_delete(app: AppHandle, paths: Vec<String>) -> CommandResult<()> {
    let home = app
        .path()
        .home_dir()
        .map_err(|e| FsError::Io(e.to_string()))?;
    let disk = DiskBrowser::new(home);
    for path in paths {
        disk.remove(&path).await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn files_local_open_path(path: std::path::PathBuf) -> CommandResult<()> {
    // Pass a native filesystem path to the system's default application.
    Ok(SystemOpener.open(&path).map_err(FsError::Io)?)
}

/// Which local paths named in a Local terminal's output exist (`~` is the
/// user's home directory).
#[tauri::command]
pub async fn files_local_probe_paths(
    app: AppHandle,
    paths: Vec<String>,
) -> CommandResult<Vec<Option<ProbedPath>>> {
    let home = app
        .path()
        .home_dir()
        .map_err(|e| FsError::Io(e.to_string()))?;
    Ok(files::probe_paths(Arc::new(DiskBrowser::new(home)), paths).await)
}

/// Shows a local file or folder in the system file manager.
#[tauri::command]
pub async fn files_local_reveal(path: std::path::PathBuf) -> CommandResult<()> {
    tauri::async_runtime::spawn_blocking(move || tauri_plugin_opener::reveal_item_in_dir(path))
        .await
        .map_err(std::io::Error::other)?
        .map_err(std::io::Error::other)?;
    Ok(())
}

/// Which paths named in a remote Terminal's output exist on its Host, over
/// the Host's shared session. Fails with `notConnected` without a
/// Connection.
#[tauri::command]
pub async fn files_probe_paths(
    connections: State<'_, ConnectionManager>,
    host_id: HostId,
    paths: Vec<String>,
) -> CommandResult<Vec<Option<ProbedPath>>> {
    let session = connections.live_files(&host_id).await?;
    Ok(files::probe_paths(session, paths).await)
}

/// The Host's shared session on its live Connection
/// (`ConnectionManager::live_files`: SFTP, or Limited file access), looked
/// up anew on every call: what transfers and remote edits run on.
pub fn live_sftp(app: AppHandle, host_id: HostId) -> OpenRemote {
    Arc::new(move || {
        let app = app.clone();
        let host_id = host_id.clone();
        Box::pin(async move { app.state::<ConnectionManager>().live_files(&host_id).await })
    })
}

/// Resolves the home directory over the Host's existing Connection.
#[tauri::command]
pub async fn files_remote_home(
    connections: State<'_, ConnectionManager>,
    host_id: HostId,
) -> CommandResult<String> {
    Ok(connections.live_files(&host_id).await?.home().await?)
}

/// Lists a directory: `""`/`~` is home, `~/x` under it; the server resolves
/// the rest. The listing carries the resolved path.
#[tauri::command]
pub async fn files_list(
    registry: State<'_, FsRegistry>,
    id: FsId,
    path: String,
) -> CommandResult<Listing> {
    let fs = registry.get(id).ok_or_else(CommandError::not_open)?;
    Ok(files::browse(fs.as_ref(), &path).await?)
}

/// The optional operations the open file system supports, so the File panel
/// shows only the entries that work.
#[tauri::command]
pub fn files_capabilities(
    registry: State<'_, FsRegistry>,
    id: FsId,
) -> CommandResult<FsCapabilities> {
    let fs = registry.get(id).ok_or_else(CommandError::not_open)?;
    Ok(fs.capabilities())
}

/// The value of the environment variable `name` where the file system `id`
/// lives (`null` when unset), for `$NAME` in the path bar. Rejects with
/// `invalidName` for anything but a plain variable name.
#[tauri::command]
pub async fn files_environment_variable(
    registry: State<'_, FsRegistry>,
    id: FsId,
    name: String,
) -> CommandResult<Option<String>> {
    let fs = registry.get(id).ok_or_else(CommandError::not_open)?;
    Ok(fs.environment_variable(&name).await?)
}

/// Creates the directory `path`. Rejects with `alreadyExists` if the name
/// is taken.
#[tauri::command]
pub async fn files_create_dir(
    registry: State<'_, FsRegistry>,
    id: FsId,
    path: String,
) -> CommandResult<()> {
    let fs = registry.get(id).ok_or_else(CommandError::not_open)?;
    Ok(fs.create_dir(&path).await?)
}

/// Creates an empty file at `path`, rejecting with `alreadyExists` if taken.
#[tauri::command]
pub async fn files_create_empty(
    registry: State<'_, FsRegistry>,
    id: FsId,
    path: String,
) -> CommandResult<()> {
    let fs = registry.get(id).ok_or_else(CommandError::not_open)?;
    Ok(fs.create_empty_file(&path).await?)
}

/// Renames `from` to `to`, never replacing an existing `to`
/// (`alreadyExists`).
#[tauri::command]
pub async fn files_rename(
    registry: State<'_, FsRegistry>,
    id: FsId,
    from: String,
    to: String,
) -> CommandResult<()> {
    let fs = registry.get(id).ok_or_else(CommandError::not_open)?;
    Ok(fs.rename(&from, &to).await?)
}

/// Copies `from` to `to` on the same Host, never replacing an existing `to`
/// (`alreadyExists`): by the Host itself where it can, else through this
/// computer. Says which.
#[tauri::command]
pub async fn files_copy(
    registry: State<'_, FsRegistry>,
    id: FsId,
    from: String,
    to: String,
) -> CommandResult<files::CopyRoute> {
    let fs = registry.get(id).ok_or_else(CommandError::not_open)?;
    Ok(files::copy_entry(fs.as_ref(), &from, &to).await?)
}

/// Creates the symlink `link` pointing to `target` (stored as given), never
/// replacing an existing `link` (`alreadyExists`).
#[tauri::command]
pub async fn files_create_symlink(
    registry: State<'_, FsRegistry>,
    id: FsId,
    target: String,
    link: String,
) -> CommandResult<()> {
    let fs = registry.get(id).ok_or_else(CommandError::not_open)?;
    Ok(fs.create_symlink(&target, &link).await?)
}

/// Which archive tools the Host behind an open file system has (probed once
/// per Connection), so the File panel can disable what it cannot do.
#[tauri::command]
pub async fn files_archive_tools(
    registry: State<'_, FsRegistry>,
    id: FsId,
) -> CommandResult<sshastra_core::files::ArchiveTools> {
    let fs = registry.get(id).ok_or_else(CommandError::not_open)?;
    Ok(fs.archive_tools().await?)
}

/// Archives direct children of a remote directory into a new tar.gz or zip file.
#[tauri::command]
pub async fn files_compress(
    registry: State<'_, FsRegistry>,
    id: FsId,
    directory: String,
    names: Vec<String>,
    archive: String,
) -> CommandResult<()> {
    let fs = registry.get(id).ok_or_else(CommandError::not_open)?;
    Ok(fs.compress(&directory, &names, &archive).await?)
}

/// Expands a remote archive into a new sibling directory.
#[tauri::command]
pub async fn files_extract_archive(
    registry: State<'_, FsRegistry>,
    id: FsId,
    directory: String,
    archive: String,
) -> CommandResult<()> {
    let fs = registry.get(id).ok_or_else(CommandError::not_open)?;
    Ok(fs.extract_archive(&directory, &archive).await?)
}

/// How many entries deleting `paths` would remove (each path counts itself
/// and, for a directory, everything under it), for the confirmation.
#[tauri::command]
pub async fn files_count(
    registry: State<'_, FsRegistry>,
    id: FsId,
    paths: Vec<String>,
) -> CommandResult<u64> {
    let fs = registry.get(id).ok_or_else(CommandError::not_open)?;
    let mut total = 0;
    for path in &paths {
        total += files::count_tree(fs.as_ref(), path).await?;
    }
    Ok(total)
}

/// Calculates a folder's size. The request ID is sent once cancellation can
/// be delivered, including when the File panel has already asked to cancel.
#[tauri::command]
pub async fn files_folder_size(
    registry: State<'_, FsRegistry>,
    id: FsId,
    path: String,
    on_start: Channel<u64>,
) -> CommandResult<Option<u64>> {
    scan(&registry, id, on_start, |fs, cancelled| async move {
        fs.folder_size(&path, cancelled).await
    })
    .await
}

/// Works out the SHA-256 of a file: by the Host where it can, else read
/// through this computer. Cancelled like the other scans
/// (`files_cancel_scan`), which returns `None`.
#[tauri::command]
pub async fn files_checksum(
    registry: State<'_, FsRegistry>,
    id: FsId,
    path: String,
    on_start: Channel<u64>,
) -> CommandResult<Option<files::FileChecksum>> {
    scan(&registry, id, on_start, |fs, cancelled| async move {
        fs.checksum(&path, cancelled).await
    })
    .await
}

/// What the Properties dialog shows beyond a listing entry.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileProperties {
    owner: Option<String>,
    group: Option<String>,
    disk: Option<files::DiskSpace>,
}

/// The names of `uid` / `gid` and the free space of the file system
/// holding `path`; each `null` when the server cannot say.
#[tauri::command]
pub async fn files_properties(
    registry: State<'_, FsRegistry>,
    id: FsId,
    path: String,
    uid: Option<u32>,
    gid: Option<u32>,
) -> CommandResult<FileProperties> {
    let fs = registry.get(id).ok_or_else(CommandError::not_open)?;
    let (names, disk) = tokio::join!(fs.owner_names(uid, gid), fs.disk_space(&path));
    let names = names?;
    Ok(FileProperties {
        owner: names.user,
        group: names.group,
        disk: disk?,
    })
}

#[tauri::command]
pub async fn files_search_names(
    registry: State<'_, FsRegistry>,
    id: FsId,
    path: String,
    query: String,
    mode: NameSearchMode,
    on_start: Channel<u64>,
) -> CommandResult<Option<NameSearchResult>> {
    scan(&registry, id, on_start, |fs, cancelled| async move {
        fs.search_names(&path, &query, mode, cancelled).await
    })
    .await
}

async fn scan<T, F>(
    registry: &FsRegistry,
    id: FsId,
    on_start: Channel<u64>,
    run: impl FnOnce(Arc<dyn RemoteFs>, oneshot::Receiver<()>) -> F,
) -> CommandResult<Option<T>>
where
    F: Future<Output = FsResult<Option<T>>>,
{
    let (request, fs, cancelled) = registry.start_scan(id).ok_or_else(CommandError::not_open)?;
    let result = if on_start.send(request).is_ok() {
        run(fs, cancelled).await.map_err(Into::into)
    } else {
        Ok(None)
    };
    registry.cancel_scan(id, request);
    result
}

/// Compares the local folder `local_path` with the remote folder
/// `remote_path` of File panel `id`, following the upload exclude patterns.
/// `on_progress` hears how many entries have been compared, at most every
/// 100 ms. Cancelled like the other scans (`files_cancel_scan`), which
/// returns `None`.
#[tauri::command]
pub async fn files_compare_folders(
    registry: State<'_, FsRegistry>,
    transfers: State<'_, TransfersState>,
    id: FsId,
    local_path: std::path::PathBuf,
    remote_path: String,
    on_start: Channel<u64>,
    on_progress: Channel<u64>,
) -> CommandResult<Option<FolderComparison>> {
    let exclude = transfers.queue().upload_exclude();
    let last = std::sync::Mutex::new(None::<std::time::Instant>);
    let progress = move |count: u64| {
        let mut last = last.lock().unwrap_or_else(|p| p.into_inner());
        if last.is_none_or(|at| at.elapsed() >= std::time::Duration::from_millis(100)) {
            *last = Some(std::time::Instant::now());
            let _ = on_progress.send(count);
        }
    };
    scan(&registry, id, on_start, |fs, cancelled| async move {
        files::compare_folders(
            &DiskFs,
            &local_path,
            fs.as_ref(),
            &remote_path,
            &exclude,
            cancelled,
            &progress,
        )
        .await
    })
    .await
}

#[tauri::command]
pub fn files_cancel_scan(registry: State<'_, FsRegistry>, id: FsId, request_id: u64) {
    registry.cancel_scan(id, request_id);
}

/// Deletes `paths`, directories with everything in them; symlinks are
/// deleted, not followed. Stops at the first failure.
#[tauri::command]
pub async fn files_delete(
    registry: State<'_, FsRegistry>,
    id: FsId,
    paths: Vec<String>,
) -> CommandResult<()> {
    let fs = registry.get(id).ok_or_else(CommandError::not_open)?;
    for path in &paths {
        files::remove_tree(fs.as_ref(), path).await?;
    }
    Ok(())
}

/// Changes ownership and permission bits, optionally applying the mode to a folder tree.
#[tauri::command]
pub async fn files_chmod(
    registry: State<'_, FsRegistry>,
    id: FsId,
    path: String,
    change: PermissionChange,
) -> CommandResult<()> {
    let fs = registry.get(id).ok_or_else(CommandError::not_open)?;
    Ok(files::change_permissions(fs.as_ref(), &path, change).await?)
}

/// The whole contents of the file `path`, for the File panel's preview: raw
/// bytes (an `ArrayBuffer` in the renderer). Rejects with `tooLarge` past the
/// whole-file read limit, the Remote edit limit.
#[tauri::command]
pub async fn files_read(
    registry: State<'_, FsRegistry>,
    id: FsId,
    path: String,
) -> CommandResult<tauri::ipc::Response> {
    let fs = registry.get(id).ok_or_else(CommandError::not_open)?;
    Ok(tauri::ipc::Response::new(fs.read_file(&path).await?))
}

/// Closes the SFTP session; closing one that is already gone is fine.
/// Async so the session is dropped on the Tokio runtime, where it closes its
/// channel.
#[tauri::command]
pub async fn files_close(
    window: WebviewWindow,
    registry: State<'_, FsRegistry>,
    id: FsId,
) -> CommandResult<()> {
    let _ = windows::with_resources(&window, |resources| resources.files.remove(&id));
    registry.remove(id);
    Ok(())
}

fn track_files(
    window: &WebviewWindow,
    registry: &FsRegistry,
    id: FsId,
    remote: Option<std::sync::Weak<SftpFs>>,
) -> CommandResult<FsId> {
    if let Err(error) =
        windows::with_resources(window, |resources| resources.files.insert(id, remote))
    {
        registry.remove(id);
        return Err(error);
    }
    Ok(id)
}

/// Dragging files out of the panel needs SFTP, so a Limited file access
/// panel offers no source for it.
fn track_remote_files(
    window: &WebviewWindow,
    registry: &FsRegistry,
    fs: HostFiles,
) -> CommandResult<FsId> {
    let (fs, sftp) = fs.into_shared();
    let remote = sftp.as_ref().map(Arc::downgrade);
    track_files(window, registry, registry.insert(fs), remote)
}
