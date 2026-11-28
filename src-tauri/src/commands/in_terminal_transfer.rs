//! The app's local end of In-terminal transfers (`terminal::LocalEnd`).
//!
//! A download goes to the folder set in the `transfers` settings section
//! (`inTerminalDownloadDirectory`) when it is set and exists. Otherwise the
//! Terminal's renderer asks for one with the system folder picker: the
//! question is JSON `{ "inTerminalTransfer": { "requestId": n, "question":
//! "downloadDirectory" } }` on the Terminal's channel, answered with
//! `terminal_transfer_answer` (`path: null` declines).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::Serialize;
use sshastra_core::files::{DiskFs, LocalFs};
use sshastra_core::ssh::BoxFuture;
use sshastra_core::terminal::{InTerminalTransferSettings, LocalEnd};
use tauri::ipc::InvokeResponseBody;
use tauri::{AppHandle, Manager, State, Webview};
use tokio::sync::oneshot;

use super::settings::SettingsState;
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

struct Pending {
    route: Arc<TerminalRoute>,
    reply: oneshot::Sender<Option<PathBuf>>,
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
    ) -> BoxFuture<'static, Option<PathBuf>> {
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
    fn answer(&self, webview: &str, id: u64, path: Option<PathBuf>) {
        let mut requests = self.lock();
        let from_terminal = requests
            .get(&id)
            .is_some_and(|pending| pending.route.lock().delivery.webview == webview);
        if from_terminal {
            if let Some(pending) = requests.remove(&id) {
                let _ = pending.reply.send(path);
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
        let pending = self
            .app
            .state::<Arc<PendingTransferQuestions>>()
            .inner()
            .clone();
        pending.ask(&self.route, "downloadDirectory")
    }
}

/// Answers an In-terminal transfer question: the folder chosen, or `null`.
#[tauri::command]
pub(crate) fn terminal_transfer_answer(
    webview: Webview,
    pending: State<'_, Arc<PendingTransferQuestions>>,
    request_id: u64,
    path: Option<PathBuf>,
) {
    pending.answer(webview.label(), request_id, path);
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

        pending.answer("other", id, Some(PathBuf::from("/elsewhere")));
        pending.answer("main", id, Some(PathBuf::from("/Users/me/Downloads")));
        assert_eq!(
            answer.await.unwrap(),
            Some(PathBuf::from("/Users/me/Downloads"))
        );
        assert!(pending.lock().is_empty());
    }
}
