//! A [`Prompter`] that asks the user through the front end: each question is
//! pushed over a `Channel` with an id, and the UI replies with the
//! `prompt_answer` command carrying the same id. Progress on that Channel
//! has no id and needs no reply.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use sshastra_core::ssh::{
    BoxFuture, ConnectProgress, HostKeyDecision, HostKeyPrompt, KeyboardInteractivePrompt,
    PassphrasePrompt, PasswordPrompt, PromptKind, Prompter, Secret, SudoPasswordPrompt,
};
use sshastra_core::terminal::ConnectionState;
use tauri::ipc::Channel;
use tokio::sync::oneshot;

/// A question or progress update sent on a connect's prompt channel.
#[derive(Clone, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PromptRequest {
    Progress {
        progress: ConnectProgress,
    },
    Reconnect {
        state: ConnectionState,
    },
    HostKey {
        id: u64,
        host: String,
        port: u16,
        algorithm: String,
        fingerprint: String,
    },
    Password {
        id: u64,
        host: String,
        user: String,
        retry: bool,
        proxy: bool,
        /// Offer a "save" checkbox (the CredentialVault works).
        can_save: bool,
    },
    Passphrase {
        id: u64,
        key_path: String,
        retry: bool,
        can_save: bool,
    },
    KeyboardInteractive {
        id: u64,
        host: String,
        user: String,
        name: String,
        instructions: String,
        prompts: Vec<KeyboardInteractiveField>,
        /// Handshake time left in ms, standing still while the question is open.
        time_left_ms: Option<u64>,
    },
    /// The password `sudo` asks for to start Elevated file access; answered
    /// like `Password`, and never saved.
    SudoPassword {
        id: u64,
        host: String,
        user: String,
        /// The account whose password sudo wants (the user, or root).
        asked_for: String,
        retry: bool,
    },
}

/// One question of a keyboard-interactive round.
#[derive(Clone, Serialize)]
pub struct KeyboardInteractiveField {
    pub text: String,
    /// Show the answer while typing (false for secrets).
    pub echo: bool,
    /// `password`, `oneTimeCode` or `other`.
    pub kind: PromptKind,
}

/// The user's reply, sent back with `prompt_answer`.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PromptAnswer {
    HostKey {
        decision: HostKeyDecision,
    },
    Password {
        password: Option<String>,
        /// Keep it in the CredentialVault once it works.
        #[serde(default)]
        save: bool,
    },
    Passphrase {
        passphrase: Option<String>,
        #[serde(default)]
        save: bool,
    },
    KeyboardInteractive {
        answers: Option<Vec<String>>,
    },
}

/// Prompts waiting for an answer, shared by every connect in progress.
pub struct PendingPrompts {
    next_id: AtomicU64,
    // None after the owning Window closes. A connect cannot leave a prompt behind
    // even if it reaches authentication during or after Window teardown.
    waiting: Mutex<Option<HashMap<u64, oneshot::Sender<PromptAnswer>>>>,
}

impl Default for PendingPrompts {
    fn default() -> Self {
        Self {
            next_id: AtomicU64::new(0),
            waiting: Mutex::new(Some(HashMap::new())),
        }
    }
}

impl PendingPrompts {
    pub fn close(&self) {
        *self.lock() = None;
    }
    /// Delivers `answer` to the prompt `id`. Unknown ids (already answered or
    /// abandoned) are ignored.
    pub fn answer(&self, id: u64, answer: PromptAnswer) {
        if let Some(tx) = self.lock().as_mut().and_then(|waiting| waiting.remove(&id)) {
            let _ = tx.send(answer);
        }
    }

    fn register(&self) -> Option<(u64, oneshot::Receiver<PromptAnswer>)> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = oneshot::channel();
        self.lock().as_mut()?.insert(id, tx);
        Some((id, rx))
    }

    fn lock(
        &self,
    ) -> std::sync::MutexGuard<'_, Option<HashMap<u64, oneshot::Sender<PromptAnswer>>>> {
        self.waiting
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[derive(Clone)]
pub(crate) struct PromptEndpoint {
    pub pending: Arc<PendingPrompts>,
    pub channel: Channel<PromptRequest>,
}

pub(crate) struct ChannelPrompter(Box<dyn Fn() -> Option<PromptEndpoint> + Send + Sync>);

impl ChannelPrompter {
    pub(crate) fn new(pending: Arc<PendingPrompts>, channel: Channel<PromptRequest>) -> Self {
        let endpoint = PromptEndpoint { pending, channel };
        Self::routed(move || Some(endpoint.clone()))
    }

    pub(crate) fn routed(
        endpoint: impl Fn() -> Option<PromptEndpoint> + Send + Sync + 'static,
    ) -> Self {
        Self(Box::new(endpoint))
    }

    /// Sends the request built for a fresh id and waits for the reply.
    /// `None` if the webview went away.
    async fn ask(&self, request: impl FnOnce(u64) -> PromptRequest) -> Option<PromptAnswer> {
        let endpoint = (self.0)()?;
        let (id, rx) = endpoint.pending.register()?;
        if endpoint.channel.send(request(id)).is_err() {
            if let Some(waiting) = endpoint.pending.lock().as_mut() {
                waiting.remove(&id);
            }
            return None;
        }
        rx.await.ok()
    }

    fn password_question(
        &self,
        prompt: PasswordPrompt,
        proxy: bool,
    ) -> BoxFuture<'_, Option<Secret>> {
        Box::pin(async move {
            let answer = self
                .ask(|id| PromptRequest::Password {
                    id,
                    host: prompt.host,
                    user: prompt.user,
                    retry: prompt.retry,
                    proxy,
                    can_save: prompt.can_save,
                })
                .await;
            match answer {
                Some(PromptAnswer::Password { password, save }) => {
                    password.map(|value| Secret { value, save })
                }
                _ => None,
            }
        })
    }
}

impl Prompter for ChannelPrompter {
    fn progress(&self, progress: ConnectProgress) {
        if let Some(endpoint) = (self.0)() {
            let _ = endpoint.channel.send(PromptRequest::Progress { progress });
        }
    }

    fn confirm_host_key(&self, prompt: HostKeyPrompt) -> BoxFuture<'_, HostKeyDecision> {
        Box::pin(async move {
            let answer = self
                .ask(|id| PromptRequest::HostKey {
                    id,
                    host: prompt.host,
                    port: prompt.port,
                    algorithm: prompt.algorithm,
                    fingerprint: prompt.fingerprint,
                })
                .await;
            match answer {
                Some(PromptAnswer::HostKey { decision }) => decision,
                _ => HostKeyDecision::Reject,
            }
        })
    }

    fn password(&self, prompt: PasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        self.password_question(prompt, false)
    }

    fn proxy_password(&self, prompt: PasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        self.password_question(prompt, true)
    }

    fn passphrase(&self, prompt: PassphrasePrompt) -> BoxFuture<'_, Option<Secret>> {
        Box::pin(async move {
            let answer = self
                .ask(|id| PromptRequest::Passphrase {
                    id,
                    key_path: prompt.key_path.display().to_string(),
                    retry: prompt.retry,
                    can_save: prompt.can_save,
                })
                .await;
            match answer {
                Some(PromptAnswer::Passphrase { passphrase, save }) => {
                    passphrase.map(|value| Secret { value, save })
                }
                _ => None,
            }
        })
    }

    fn keyboard_interactive(
        &self,
        prompt: KeyboardInteractivePrompt,
    ) -> BoxFuture<'_, Option<Vec<String>>> {
        Box::pin(async move {
            let count = prompt.prompts.len();
            let answer = self
                .ask(|id| PromptRequest::KeyboardInteractive {
                    id,
                    host: prompt.host,
                    user: prompt.user,
                    name: prompt.name,
                    instructions: prompt.instructions,
                    prompts: prompt
                        .prompts
                        .into_iter()
                        .map(|q| KeyboardInteractiveField {
                            text: q.text,
                            echo: q.echo,
                            kind: q.kind,
                        })
                        .collect(),
                    time_left_ms: prompt
                        .time_left
                        .map(|left| u64::try_from(left.as_millis()).unwrap_or(u64::MAX)),
                })
                .await;
            match answer {
                // One answer per question, or the server would reject the round.
                Some(PromptAnswer::KeyboardInteractive {
                    answers: Some(answers),
                }) if answers.len() == count => Some(answers),
                _ => None,
            }
        })
    }

    fn sudo_password(&self, prompt: SudoPasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        Box::pin(async move {
            let answer = self
                .ask(|id| PromptRequest::SudoPassword {
                    id,
                    host: prompt.host,
                    user: prompt.user,
                    asked_for: prompt.asked_for,
                    retry: prompt.retry,
                })
                .await;
            match answer {
                // Never kept, whatever the answer asks.
                Some(PromptAnswer::Password { password, .. }) => password.map(Secret::new),
                _ => None,
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_key_answers_decode_all_three_frontend_choices() {
        for (wire, expected) in [
            ("saveAndTrust", HostKeyDecision::SaveAndTrust),
            ("trustForRun", HostKeyDecision::TrustForRun),
            ("reject", HostKeyDecision::Reject),
        ] {
            let answer = serde_json::from_value(serde_json::json!({
                "type": "hostKey",
                "decision": wire,
            }))
            .unwrap();
            assert!(matches!(answer, PromptAnswer::HostKey { decision } if decision == expected));
        }
    }

    #[test]
    fn keyboard_interactive_questions_carry_the_time_left() {
        let request = PromptRequest::KeyboardInteractive {
            id: 7,
            host: "example.com".into(),
            user: "me".into(),
            name: String::new(),
            instructions: String::new(),
            prompts: Vec::new(),
            time_left_ms: Some(14_000),
        };
        let wire = serde_json::to_value(request).unwrap();
        assert_eq!(wire["type"], "keyboardInteractive");
        assert_eq!(wire["timeLeftMs"], 14_000);
    }
}
