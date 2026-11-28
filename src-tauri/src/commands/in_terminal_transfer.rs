//! The app's local end of In-terminal transfers (`terminal::LocalEnd`).
//!
//! A download goes to the folder set in the `transfers` settings section
//! (`inTerminalDownloadDirectory`) when it is set and exists. Otherwise the
//! Terminal's renderer asks for one with the system folder picker, and an
//! upload (`trz`) asks for files or folders with the system picker: the
//! question is JSON `{ "inTerminalTransfer": { "requestId": n, "question":
//! "downloadDirectory" | "uploadFiles" | "uploadFolders" } }` on the
//! Terminal's channel, answered with `terminal_transfer_answer` (`paths:
//! null` declines). JSON `{ "inTerminalTransferRunning": bool }` says when
//! a transfer starts and ends. What the Terminal shows is worded from the
//! `terminal.inTerminalTransfer` copy in the Interface language.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::Serialize;
use serde_json::Value;
use sshastra_core::files::{DiskFs, LocalFs};
use sshastra_core::ssh::BoxFuture;
use sshastra_core::terminal::{
    InTerminalTransferSettings, LocalEnd, TerminalId, TerminalRegistry, TransferFailure,
    TransferText,
};
use tauri::ipc::InvokeResponseBody;
use tauri::{AppHandle, Manager, State, Webview, WebviewWindow};
use tokio::sync::oneshot;

use super::notifications::NotificationLocale;
use super::settings::SettingsState;
use super::terminal::with_terminal;
use crate::error::CommandResult;
use crate::terminal_handoff::TerminalRoute;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct QuestionMessage {
    in_terminal_transfer: Question,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Question {
    request_id: u64,
    question: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RunningMessage {
    in_terminal_transfer_running: bool,
}

struct Pending {
    route: Arc<TerminalRoute>,
    reply: oneshot::Sender<Option<Vec<PathBuf>>>,
}

/// Questions to renderers waiting for an answer, by request id.
#[derive(Default)]
pub(crate) struct PendingTransferQuestions {
    next: AtomicU64,
    requests: Mutex<HashMap<u64, Pending>>,
}

/// Forgets a question once its asker stops waiting.
struct Asked {
    pending: Arc<PendingTransferQuestions>,
    id: u64,
}

impl Drop for Asked {
    fn drop(&mut self) {
        self.pending.lock().remove(&self.id);
    }
}

impl PendingTransferQuestions {
    fn ask(
        self: &Arc<Self>,
        route: &Arc<TerminalRoute>,
        question: &'static str,
    ) -> BoxFuture<'static, Option<Vec<PathBuf>>> {
        let (reply, answer) = oneshot::channel();
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        self.lock().insert(
            id,
            Pending {
                route: Arc::clone(route),
                reply,
            },
        );
        let asked = Asked {
            pending: Arc::clone(self),
            id,
        };
        let message = QuestionMessage {
            in_terminal_transfer: Question {
                request_id: id,
                question,
            },
        };
        if let Ok(json) = serde_json::to_string(&message) {
            route.send(InvokeResponseBody::Json(json));
        }
        Box::pin(async move {
            let _asked = asked;
            answer.await.ok().flatten()
        })
    }

    /// Only the Window now showing the Terminal answers.
    fn answer(&self, webview: &str, id: u64, paths: Option<Vec<PathBuf>>) {
        let mut requests = self.lock();
        let from_terminal = requests
            .get(&id)
            .is_some_and(|pending| pending.route.lock().delivery.webview == webview);
        if from_terminal {
            if let Some(pending) = requests.remove(&id) {
                let _ = pending.reply.send(paths);
            }
        }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<u64, Pending>> {
        self.requests.lock().unwrap_or_else(|p| p.into_inner())
    }
}

/// The local end of one remote Terminal's In-terminal transfers.
pub(crate) struct TerminalTransferEnd {
    pub(crate) app: AppHandle,
    pub(crate) route: Arc<TerminalRoute>,
}

impl LocalEnd for TerminalTransferEnd {
    fn fs(&self) -> Arc<dyn LocalFs> {
        Arc::new(DiskFs)
    }

    fn download_directory(&self) -> BoxFuture<'static, Option<PathBuf>> {
        let settings: InTerminalTransferSettings = self
            .app
            .state::<SettingsState>()
            .with(|store| Ok(store.section(InTerminalTransferSettings::SECTION)))
            .unwrap_or_default();
        if let Some(folder) = settings
            .in_terminal_download_directory
            .filter(|folder| folder.is_absolute() && folder.is_dir())
        {
            return Box::pin(async move { Some(folder) });
        }
        let answer = self.ask("downloadDirectory");
        Box::pin(async move {
            match answer.await?.as_slice() {
                [folder] => Some(folder.clone()),
                _ => None,
            }
        })
    }

    fn upload_paths(&self, folders: bool) -> BoxFuture<'static, Option<Vec<PathBuf>>> {
        self.ask(if folders {
            "uploadFolders"
        } else {
            "uploadFiles"
        })
    }

    fn text(&self, text: &TransferText) -> String {
        render(NotificationLocale::current(&self.app).messages(), text)
    }

    fn running(&self, running: bool) {
        let message = RunningMessage {
            in_terminal_transfer_running: running,
        };
        if let Ok(json) = serde_json::to_string(&message) {
            self.route.send(InvokeResponseBody::Json(json));
        }
    }
}

impl TerminalTransferEnd {
    fn ask(&self, question: &'static str) -> BoxFuture<'static, Option<Vec<PathBuf>>> {
        let pending = self
            .app
            .state::<Arc<PendingTransferQuestions>>()
            .inner()
            .clone();
        pending.ask(&self.route, question)
    }
}

/// `text` in the language of `messages` (a bundled locale file).
fn render(messages: &Value, text: &TransferText) -> String {
    let copy = &messages["terminal"]["inTerminalTransfer"];
    let plural = |key: &str, count: usize| {
        let form = if count == 1 { "one" } else { "other" };
        message(&copy[format!("{key}_{form}")]).replace("{{count}}", &count.to_string())
    };
    match text {
        TransferText::Progress {
            name,
            percent,
            done,
            total,
            speed,
        } => message(&copy["progress"])
            .replace("{{percent}}", &percent.to_string())
            .replace("{{done}}", done)
            .replace("{{total}}", total)
            .replace("{{speed}}", speed)
            // Last: a name is the Host's text, never read for placeholders.
            .replace("{{name}}", name),
        TransferText::Saved { count, folder } => {
            plural("saved", *count).replace("{{folder}}", folder)
        }
        TransferText::Sent { count } => plural("sent", *count),
        TransferText::Stopped => message(&copy["stopped"]),
        TransferText::Interrupted => message(&copy["interrupted"]),
        TransferText::DuringBroadcast => message(&copy["duringBroadcast"]),
        TransferText::Failed(failure) => {
            let failures = &copy["failures"];
            let (kind, placeholder, value): (&str, &str, &str) = match failure {
                TransferFailure::NotFound { path } => ("notFound", "{{path}}", path.as_str()),
                TransferFailure::PermissionDenied { path } => {
                    ("permissionDenied", "{{path}}", path)
                }
                TransferFailure::NotAFolder { path } => ("notAFolder", "{{path}}", path),
                TransferFailure::NotAFile { path } => ("notAFile", "{{path}}", path),
                TransferFailure::AlreadyExists { path } => ("alreadyExists", "{{path}}", path),
                TransferFailure::NotAbsolute { path } => ("notAbsolute", "{{path}}", path),
                TransferFailure::Changed { path } => ("changed", "{{path}}", path),
                TransferFailure::NoFreeName { name } => ("noFreeName", "{{name}}", name),
                TransferFailure::Checksum => ("checksum", "", ""),
                TransferFailure::Timeout => ("timeout", "", ""),
                TransferFailure::Protocol => ("protocol", "", ""),
                TransferFailure::Unsupported => ("unsupported", "", ""),
                TransferFailure::Io { message } => ("io", "{{message}}", message),
            };
            let reason = message(&failures[kind]);
            let reason = if placeholder.is_empty() {
                reason
            } else {
                reason.replace(placeholder, value)
            };
            let (before, after) = message(&copy["failed"])
                .split_once("{{reason}}")
                .map(|(before, after)| (before.to_owned(), after.to_owned()))
                .expect("a reason placeholder");
            format!("{before}{reason}{after}")
        }
    }
}

fn message(value: &Value) -> String {
    value
        .as_str()
        .expect("In-terminal transfer copy")
        .to_owned()
}

/// Answers an In-terminal transfer question: the folder or files chosen
/// (absolute paths), or `null`.
#[tauri::command]
pub(crate) fn terminal_transfer_answer(
    webview: Webview,
    pending: State<'_, Arc<PendingTransferQuestions>>,
    request_id: u64,
    paths: Option<Vec<PathBuf>>,
) {
    let paths = paths.filter(|paths| paths.iter().all(|path| path.is_absolute()));
    pending.answer(webview.label(), request_id, paths);
}

/// Broadcast types into this Terminal (`on`) or no longer does: no
/// In-terminal transfer starts while it does.
#[tauri::command]
pub(crate) async fn terminal_set_broadcasting(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
    on: bool,
) -> CommandResult<()> {
    with_terminal(&window, id, || Ok(registry.set_broadcasting(id, on)?))
}

/// Uploads files dropped on a remote Terminal with an In-terminal transfer:
/// types `trz` at the shell's prompt `prompt_id` if it is still idle, and
/// the transfer sends `paths` without asking.
#[tauri::command]
pub(crate) async fn terminal_upload_at_prompt(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
    prompt_id: u64,
    paths: Vec<PathBuf>,
) -> CommandResult<()> {
    if paths.is_empty() || paths.iter().any(|path| !path.is_absolute()) {
        return Err(sshastra_core::terminal::TerminalError::Io(
            "dropped paths must be absolute".into(),
        )
        .into());
    }
    with_terminal(&window, id, || {
        Ok(registry.upload_at_prompt(id, prompt_id, paths)?)
    })
}

/// Whether the Host of a remote Terminal has the upload program (`trz`).
#[tauri::command]
pub(crate) async fn terminal_in_terminal_upload_available(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
) -> CommandResult<bool> {
    let connection = with_terminal(&window, id, || Ok(registry.connection(id)?))?;
    let Some((_, connection)) = connection else {
        return Ok(false);
    };
    let limits = sshastra_core::ssh::ExecLimits::within(std::time::Duration::from_secs(5))
        .with_output_limit(4096);
    Ok(connection
        .exec("command -v trz >/dev/null 2>&1", limits)
        .await
        .is_ok_and(|output| output.status == 0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminal_handoff::TerminalDelivery;
    use sshastra_core::terminal::OutputBuffer;
    use tauri::ipc::Channel;

    #[tokio::test]
    async fn only_the_window_showing_the_terminal_answers_its_question() {
        let (send, mut receive) = tokio::sync::mpsc::unbounded_channel();
        let events = Channel::new(move |body| {
            send.send(body).unwrap();
            Ok(())
        });
        let route = TerminalRoute::new(
            TerminalDelivery {
                webview: "main".into(),
                events,
                prompts: None,
            },
            OutputBuffer::new(),
        );
        let pending = Arc::new(PendingTransferQuestions::default());
        let answer = tokio::spawn(pending.ask(&route, "downloadDirectory"));
        let InvokeResponseBody::Json(message) = receive.recv().await.unwrap() else {
            panic!("the question must be JSON");
        };
        let message: serde_json::Value = serde_json::from_str(&message).unwrap();
        assert_eq!(
            message["inTerminalTransfer"]["question"],
            "downloadDirectory"
        );
        let id = message["inTerminalTransfer"]["requestId"].as_u64().unwrap();

        pending.answer("other", id, Some(vec![PathBuf::from("/elsewhere")]));
        pending.answer("main", id, Some(vec![PathBuf::from("/Users/me/Downloads")]));
        assert_eq!(
            answer.await.unwrap(),
            Some(vec![PathBuf::from("/Users/me/Downloads")])
        );
        assert!(pending.lock().is_empty());
    }

    fn samples() -> Vec<TransferText> {
        let path = "/tmp/a {{name}}".to_owned();
        vec![
            TransferText::Progress {
                name: "report {{percent}}.pdf".into(),
                percent: 42,
                done: "1.5 MiB".into(),
                total: "3.0 MiB".into(),
                speed: "800 KiB".into(),
            },
            TransferText::Saved {
                count: 1,
                folder: "/Users/me".into(),
            },
            TransferText::Saved {
                count: 3,
                folder: "/Users/me".into(),
            },
            TransferText::Sent { count: 1 },
            TransferText::Sent { count: 2 },
            TransferText::Stopped,
            TransferText::Interrupted,
            TransferText::DuringBroadcast,
            TransferText::Failed(TransferFailure::NotFound { path: path.clone() }),
            TransferText::Failed(TransferFailure::PermissionDenied { path: path.clone() }),
            TransferText::Failed(TransferFailure::NotAFolder { path: path.clone() }),
            TransferText::Failed(TransferFailure::NotAFile { path: path.clone() }),
            TransferText::Failed(TransferFailure::AlreadyExists { path: path.clone() }),
            TransferText::Failed(TransferFailure::NotAbsolute { path: path.clone() }),
            TransferText::Failed(TransferFailure::Changed { path }),
            TransferText::Failed(TransferFailure::NoFreeName {
                name: "a.txt".into(),
            }),
            TransferText::Failed(TransferFailure::Checksum),
            TransferText::Failed(TransferFailure::Timeout),
            TransferText::Failed(TransferFailure::Protocol),
            TransferText::Failed(TransferFailure::Unsupported),
            TransferText::Failed(TransferFailure::Io {
                message: "disk full".into(),
            }),
        ]
    }

    #[test]
    fn english_copy_words_transfer_text_as_the_core_does() {
        let english = NotificationLocale::English.messages();
        for text in samples() {
            assert_eq!(render(english, &text), text.english(), "{text:?}");
        }
    }

    #[test]
    fn transfer_text_is_worded_in_each_interface_language() {
        for locale in [
            NotificationLocale::SimplifiedChinese,
            NotificationLocale::TraditionalChinese,
        ] {
            let messages = locale.messages();
            for text in samples() {
                let rendered = render(messages, &text);
                for placeholder in [
                    "{{count}}",
                    "{{folder}}",
                    "{{reason}}",
                    "{{done}}",
                    "{{message}}",
                ] {
                    assert!(!rendered.contains(placeholder), "{rendered}");
                }
                if !matches!(text, TransferText::Progress { .. }) {
                    assert_ne!(rendered, text.english(), "{text:?}");
                }
            }
        }
        let zh = NotificationLocale::SimplifiedChinese.messages();
        assert_eq!(render(zh, &TransferText::Stopped), "已停止");
    }
}
