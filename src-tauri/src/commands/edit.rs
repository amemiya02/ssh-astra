//! Remote editing commands: a remote file opened in the user's editor and
//! uploaded again on every save (`sshastra_core::edit`).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use sshastra_core::edit::{
    EditEvent, EditId, EditOwner, EditSubscription, OpenEditOptions, OpenedEdit, Opener,
    RemoteEditor,
};
use sshastra_core::files::{FsError, FsId, FsRegistry, LiveHostFs};
use sshastra_core::hosts::HostId;
use sshastra_core::ssh::ConnectionManager;
use tauri::ipc::Channel;
use tauri::{Manager, State, WebviewWindow};

use super::files::{elevated_session, live_sftp};
use crate::error::CommandResult;
use crate::prompts::{ChannelPrompter, PromptRequest};
use crate::windows;

fn send_events(channel: Channel<EditEvent>) -> impl Fn(EditEvent) + Send + Sync + 'static {
    move |event| {
        let _ = channel.send(event);
    }
}

/// The desktop file opener for a new or existing edit.
pub struct SystemOpener;

impl Opener for SystemOpener {
    fn open(&self, path: &Path) -> Result<(), String> {
        tauri_plugin_opener::open_path(path, None::<&str>).map_err(|e| e.to_string())
    }

    fn open_application(&self, path: &Path, application: &Path) -> Result<(), String> {
        if !application.is_absolute() {
            return Err("the application path must be absolute".into());
        }
        let path = std::path::absolute(path).map_err(|e| e.to_string())?;
        open_application(&path, application)
    }
}

#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn has_extension(application: &Path, extension: &str) -> bool {
    application
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case(extension))
}

#[cfg(target_os = "macos")]
fn open_application(path: &Path, application: &Path) -> Result<(), String> {
    if !has_extension(application, "app") || !application.is_dir() {
        return Err("the application bundle is unavailable".into());
    }
    open_with_plugin(path, application)
}

#[cfg(windows)]
fn open_application(path: &Path, application: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use windows_sys::Win32::System::Threading::{CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW};

    // CreateProcess receives the document as one argument. The plugin's Windows
    // explicit-app path forwards a raw parameters string to ShellExecute instead.
    if !has_extension(application, "exe") || !application.is_file() {
        return Err("the application executable is unavailable".into());
    }
    Command::new(application)
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "linux")]
fn open_application(path: &Path, application: &Path) -> Result<(), String> {
    use gtk::gio::{prelude::AppInfoExt, AppLaunchContext, DesktopAppInfo, File};

    if !application.is_file() {
        return Err("the application is unavailable".into());
    }
    if has_extension(application, "desktop") {
        let app = DesktopAppInfo::from_filename(application)
            .ok_or("the desktop application is unavailable")?;
        return app
            .launch(&[File::for_path(path)], AppLaunchContext::NONE)
            .map_err(|e| e.to_string());
    }
    open_with_plugin(path, application)
}

#[cfg(not(windows))]
fn open_with_plugin(path: &Path, application: &Path) -> Result<(), String> {
    let application = application.to_str().ok_or("invalid application path")?;
    tauri_plugin_opener::open_path(path, Some(application)).map_err(|e| e.to_string())
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn open_application(path: &Path, application: &Path) -> Result<(), String> {
    if !application.is_file() {
        return Err("the application is unavailable".into());
    }
    open_with_plugin(path, application)
}

fn edit_owner(window: &WebviewWindow) -> CommandResult<Arc<EditOwner>> {
    windows::with_resources(window, |resources| Arc::clone(&resources.edits))
}

/// Downloads `path` from `host_id` over its live Connection and opens it in
/// `application` (an absolute path the front end resolved from the `files`
/// settings or the user chose with "Open with"; `None` is the system default).
/// Upload and conflict events go to `on_event`. Opening a
/// file that is already open shows it again and returns the same id. Only
/// regular files up to 10 MB (`tooLarge`, `notAFile`); one that looks binary
/// fails with `binary` unless `allow_binary`. `elevated_fs` names the
/// elevated File panel session it is opened from (ADR 0005): the edit then
/// reads and uploads through that session only, and is separate from an
/// ordinary edit of the path.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn edit_open(
    window: WebviewWindow,
    editor: State<'_, RemoteEditor>,
    registry: State<'_, FsRegistry>,
    host_id: HostId,
    path: String,
    allow_binary: bool,
    application: Option<PathBuf>,
    elevated_fs: Option<FsId>,
    on_event: Channel<EditEvent>,
) -> CommandResult<OpenedEdit> {
    let owner = edit_owner(&window)?;
    let app = window.app_handle().clone();
    let elevated = match elevated_fs {
        Some(id) => Some(
            registry
                .elevated(id)
                .map(|_| id)
                .ok_or(FsError::NotConnected)?,
        ),
        None => None,
    };
    // An ordinary edit outlives File panel sessions and Connections: each
    // save goes over whatever Connection the Host has then. An elevated one
    // goes through its panel's session while it is open.
    let fs = Arc::new(LiveHostFs::new(match elevated {
        Some(id) => elevated_session(app, id),
        None => live_sftp(app, host_id.clone()),
    }));
    let options = OpenEditOptions {
        allow_binary,
        application: application.as_deref(),
        elevated: elevated.is_some(),
    };
    Ok(editor
        .open_subscribed(
            fs,
            &host_id,
            &path,
            options,
            EditSubscription::new(&owner, send_events(on_event)),
        )
        .await?)
}

/// Opens the current remote version alongside a conflicted edit in `application` (as for `edit_open`).
#[tauri::command]
pub async fn edit_open_conflict_copy(
    window: WebviewWindow,
    editor: State<'_, RemoteEditor>,
    id: EditId,
    conflict_id: u64,
    application: Option<PathBuf>,
    on_event: Channel<EditEvent>,
) -> CommandResult<OpenedEdit> {
    let owner = edit_owner(&window)?;
    Ok(editor
        .open_conflict_copy_subscribed(
            id,
            conflict_id,
            application.as_deref(),
            EditSubscription::new(&owner, send_events(on_event)),
        )
        .await?)
}

#[tauri::command]
pub fn edit_overwrite(
    window: WebviewWindow,
    editor: State<'_, RemoteEditor>,
    id: EditId,
    conflict_id: u64,
) -> CommandResult<()> {
    let owner = edit_owner(&window)?;
    Ok(editor.overwrite_owned(id, conflict_id, &owner)?)
}

/// Uploads the edit's temp file now (after a failed upload).
#[tauri::command]
pub fn edit_retry(
    window: WebviewWindow,
    editor: State<'_, RemoteEditor>,
    id: EditId,
) -> CommandResult<()> {
    let owner = edit_owner(&window)?;
    Ok(editor.retry_owned(id, &owner)?)
}

/// "Save with sudo" (ADR 0005): uploads the edit's temp file once through a
/// one-off Elevated file access session on the Host's live Connection,
/// asking sudo's password on `on_prompt` in this Window (never saved). A
/// sudoers file passes `visudo` first (`sudoersInvalid`, `details.output`).
/// The session closes afterwards and the edit stays ordinary. Fails as
/// `files_open_elevated` does (`cancelled` included), leaving the edit as it
/// was, or with the upload's error, which the edit's events report too.
#[tauri::command]
pub async fn edit_save_elevated(
    window: WebviewWindow,
    editor: State<'_, RemoteEditor>,
    connections: State<'_, ConnectionManager>,
    id: EditId,
    on_prompt: Channel<PromptRequest>,
) -> CommandResult<()> {
    let owner = edit_owner(&window)?;
    let host_id = editor.host_owned(id, &owner)?;
    let connection = connections
        .live(&host_id)
        .await
        .ok_or(FsError::NotConnected)?;
    let prompter = ChannelPrompter::new(windows::prompts(&window)?, on_prompt);
    let elevated = connection.open_elevated_sftp(&prompter).await?;
    let check = connection.sudoers_check();
    Ok(editor
        .save_elevated_owned(id, &owner, Arc::new(elevated), Arc::new(check))
        .await?)
}

/// Releases this Window's lease. The last lease stops uploads and deletes the temp file.
#[tauri::command]
pub fn edit_close(window: WebviewWindow, editor: State<'_, RemoteEditor>, id: EditId) {
    if let Ok(owner) = edit_owner(&window) {
        editor.release(id, &owner);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_application_or_relative_program_name_is_rejected() {
        let root = tempfile::tempdir().unwrap();
        let document = root.path().join("notes with spaces.txt");
        std::fs::write(&document, "synthetic text").unwrap();
        let missing = root.path().join(if cfg!(windows) {
            "missing.exe"
        } else {
            "missing.app"
        });
        assert!(SystemOpener.open_application(&document, &missing).is_err());
        assert!(SystemOpener
            .open_application(&document, Path::new("editor --flag"))
            .is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_desktop_entry_receives_the_literal_file_argument() {
        use std::os::unix::fs::PermissionsExt;
        use std::time::{Duration, Instant};

        let root = tempfile::tempdir().unwrap();
        let document = root.path().join("notes 名 & ' x.txt");
        let desktop_file = root.path().join("Synthetic Editor.desktop");
        let executable = root.path().join("Synthetic Editor");
        let result = document.with_extension("opened");
        std::fs::write(&document, "synthetic text").unwrap();
        std::fs::write(
            &executable,
            "#!/bin/sh\n[ \"$#\" -eq 1 ] || exit 1\nprintf '%s' \"$1\" > \"${1%.txt}.opened\"\n",
        )
        .unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::write(
            &desktop_file,
            format!(
                "[Desktop Entry]\nType=Application\nName=Synthetic Editor\nExec=\"{}\" %f\n",
                executable.display()
            ),
        )
        .unwrap();

        SystemOpener
            .open_application(&document, &desktop_file)
            .unwrap();

        let deadline = Instant::now() + Duration::from_secs(5);
        while std::fs::read_to_string(&result).ok().as_deref() != document.to_str() {
            assert!(
                Instant::now() < deadline,
                "the application did not receive {document:?}"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}
