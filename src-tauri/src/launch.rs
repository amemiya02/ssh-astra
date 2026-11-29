//! The command line and launch hand-off: brings the running desktop instance forward and keeps
//! what a launch asked for (only confirmed-safe fields) until a window takes it.

mod cli;
mod pending;
mod ssh_link;

pub(crate) use cli::LaunchRequest;
use cli::{CliError, Invocation};
use pending::PendingLaunches;
use std::ffi::OsString;
use std::io::Write;
use tauri::{AppHandle, Emitter, EventTarget, Manager, State, WebviewWindow};

/// Reads this process's arguments before any window or single-instance hand-off. Help and
/// version print and exit; anything not understood prints why plus the help and exits non-zero,
/// so a bad second invocation never reaches the running app.
pub(super) fn command_line() -> Option<LaunchRequest> {
    match parse_args(std::env::args_os()) {
        Ok(Invocation::Start(request)) => request,
        Ok(Invocation::Help) => exit_with(0, cli::help()),
        Ok(Invocation::Version) => exit_with(0, cli::version() + "\n"),
        Err(error) => exit_with(2, format!("sshastra: {error}\n\n{}", cli::help())),
    }
}

fn parse_args(args: impl IntoIterator<Item = OsString>) -> Result<Invocation, CliError> {
    let local_user = whoami::username().ok();
    cli::parse(args, local_user.as_deref())
}

fn exit_with(code: i32, text: String) -> ! {
    // A release build on Windows has no console of its own: write to the one it was run from.
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::Console::{AttachConsole, ATTACH_PARENT_PROCESS};
        AttachConsole(ATTACH_PARENT_PROCESS);
    }
    let _ = if code == 0 {
        std::io::stdout().write_all(text.as_bytes())
    } else {
        std::io::stderr().write_all(text.as_bytes())
    };
    std::process::exit(code)
}

/// Starts with what this (first) instance's own command line asked for.
pub(super) fn startup(request: Option<LaunchRequest>) -> PendingLaunches {
    let launches = PendingLaunches::default();
    launches.forward(request);
    launches
}

pub(super) fn forward(app: &AppHandle, argv: Vec<String>, _cwd: String) {
    // The system may deliver its scheduled launch after SSH Astra is already running.
    if crate::login_launch::requested(&argv) {
        return;
    }
    // The second process already refused arguments it does not understand before handing off.
    let request = match parse_args(argv.into_iter().map(OsString::from)) {
        Ok(Invocation::Start(request)) => request,
        _ => None,
    };
    if app.state::<PendingLaunches>().forward(request) {
        schedule_activation(app);
    }
}

#[cfg(target_os = "macos")]
pub(super) fn opened(app: &AppHandle, urls: Vec<tauri::Url>) {
    let links = urls
        .iter()
        .take(pending::MAX_PENDING_LAUNCHES)
        .filter_map(|url| {
            let local_user = (!url.as_str().contains('@'))
                .then(|| whoami::username().ok())
                .flatten();
            ssh_link::parse(url.as_str(), local_user.as_deref())
        })
        .map(|target| LaunchRequest::Link { target })
        .collect::<Vec<_>>();
    if !links.is_empty() && app.state::<PendingLaunches>().forward(links) {
        schedule_activation(app);
    }
}

pub(super) fn ready(app: &AppHandle) {
    if app.state::<PendingLaunches>().ready() {
        activate_window(app);
    }
}

#[cfg(target_os = "macos")]
pub(super) fn reopen(app: &AppHandle) {
    // Finder and the Dock can reopen the app without starting another process.
    if app.state::<PendingLaunches>().forward([]) {
        schedule_activation(app);
    }
}

fn schedule_activation(app: &AppHandle) {
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        if handle.state::<PendingLaunches>().take_activation() {
            activate_window(&handle);
        }
    }) {
        app.state::<PendingLaunches>().take_activation();
        log::debug!("could not schedule window activation: {error}");
    }
}

fn activate_window(app: &AppHandle) {
    let Some(window) = crate::windows::show_active(app) else {
        return;
    };
    let label = window.label();
    if app.state::<PendingLaunches>().target_for_activation(label) {
        let _ = app.emit_to(EventTarget::webview_window(label), "launch-pending", ());
    }
}

#[tauri::command]
pub(crate) fn take_launches(
    window: WebviewWindow,
    pending: State<'_, PendingLaunches>,
) -> Vec<LaunchRequest> {
    pending.take(window.label())
}

/// Reads an `ssh://` link typed into Home or the command palette with the same parser as a
/// launched link: only its destination, any password dropped. An omitted user is the local user.
#[tauri::command]
pub(crate) fn ssh_link_parse(link: String) -> Option<ssh_link::SshLinkTarget> {
    let link = link.trim();
    let local_user = (!link.contains('@'))
        .then(|| whoami::username().ok())
        .flatten();
    ssh_link::parse(link, local_user.as_deref())
}

#[cfg(feature = "e2e")]
pub(super) fn e2e_context(mut context: tauri::Context<tauri::Wry>) -> tauri::Context<tauri::Wry> {
    use std::hash::{DefaultHasher, Hash, Hasher};
    use std::path::PathBuf;
    use tauri::utils::config::AppDirectoriesOverride;

    let config = context.config_mut();
    let home = std::env::var_os("SSHASTRA_E2E_HOME").map(PathBuf::from);
    let mut namespace = DefaultHasher::new();
    if let Some(home) = home {
        home.hash(&mut namespace);
        // Keep the settings, Hosts and window state at the path seeded by the E2E harness.
        let relative_config = if cfg!(target_os = "macos") {
            "Library/Application Support"
        } else if cfg!(windows) {
            "AppData/Roaming"
        } else {
            ".config"
        };
        let directory = home.join(relative_config).join(&config.identifier);
        config.app.app_directories_override = Some(AppDirectoriesOverride::Root(directory));
    } else {
        // An unsandboxed debug binary must still never forward to the installed app.
        std::process::id().hash(&mut namespace);
    }
    // A restart with the same sandbox uses the same single-instance endpoint.
    config.identifier = format!("{}.e2e.s{:016x}", config.identifier, namespace.finish());
    context
}

#[cfg(test)]
mod tests {
    use super::ssh_link_parse;

    #[test]
    fn a_typed_link_keeps_only_its_destination() {
        let target = ssh_link_parse("  ssh://deploy:secret@example.test:2222 ".into()).unwrap();
        assert_eq!(
            serde_json::to_value(&target).unwrap(),
            serde_json::json!({"address": "example.test", "port": 2222, "user": "deploy"})
        );
        assert!(ssh_link_parse("ssh deploy@example.test".into()).is_none());
    }
}
