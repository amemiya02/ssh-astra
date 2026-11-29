//! Progress a caller can show while opening a Connection or Terminal.

use std::time::Instant;

use serde::Serialize;

use super::Prompter;
use crate::hosts::{Host, HostId};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnectStage {
    Waiting,
    Reused,
    /// Looking up the Host's address (only where this computer does it).
    Resolve,
    /// Sending the Host's port knocking sequence.
    Knock,
    /// Opening the TCP connection, or the tunnel or proxy that stands for it.
    Reach,
    HostKey,
    Authenticate,
    Shell,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProgressStatus {
    Running,
    Succeeded,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AuthMethod {
    None,
    Agent,
    KeyFile,
    Password,
    KeyboardInteractive,
}

/// Where a hop's address is resolved and its port reached from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ReachFrom {
    /// This computer, directly.
    Here,
    /// The Jump host `name`, through its `direct-tcpip` tunnel: it resolves
    /// the address and opens the TCP connection itself.
    JumpHost { name: String },
    /// The outbound proxy, which may resolve the address itself.
    Proxy,
    /// The Host's ProxyCommand, which does both its own way.
    ProxyCommand,
}

/// A step starting, changing authentication method, or ending. The elapsed
/// time is wall time for the step, including time spent answering questions.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectProgress {
    pub host_id: HostId,
    pub host_name: String,
    pub jump_host: bool,
    pub stage: ConnectStage,
    pub status: ProgressStatus,
    pub elapsed_ms: u64,
    pub method: Option<AuthMethod>,
    /// Where the step runs from: set for `resolve`, `knock` and `reach`.
    pub from: Option<ReachFrom>,
}

#[derive(Clone, Copy)]
pub(super) struct HopProgress<'a> {
    pub(super) host: &'a Host,
    pub(super) jump_host: bool,
    pub(super) prompter: &'a dyn Prompter,
}

impl<'a> HopProgress<'a> {
    pub(super) fn reused(self) {
        self.report(
            ConnectStage::Reused,
            ProgressStatus::Succeeded,
            0,
            None,
            None,
        );
    }

    fn report(
        self,
        stage: ConnectStage,
        status: ProgressStatus,
        elapsed_ms: u64,
        method: Option<AuthMethod>,
        from: Option<&ReachFrom>,
    ) {
        self.prompter.progress(ConnectProgress {
            host_id: self.host.id.clone(),
            host_name: self.host.name.clone(),
            jump_host: self.jump_host,
            stage,
            status,
            elapsed_ms,
            method,
            from: from.cloned(),
        });
    }

    pub(super) fn start(self, stage: ConnectStage) -> ActiveStep<'a> {
        self.start_step(stage, None)
    }

    /// Starts a step that runs from `from` (resolve, knock, reach).
    pub(super) fn start_from(self, stage: ConnectStage, from: ReachFrom) -> ActiveStep<'a> {
        self.start_step(stage, Some(from))
    }

    fn start_step(self, stage: ConnectStage, from: Option<ReachFrom>) -> ActiveStep<'a> {
        let step = ActiveStep {
            hop: self,
            stage,
            from,
            since: Instant::now(),
            method: None,
            finished: false,
        };
        step.report(ProgressStatus::Running);
        step
    }
}

pub(super) struct ActiveStep<'a> {
    hop: HopProgress<'a>,
    stage: ConnectStage,
    from: Option<ReachFrom>,
    since: Instant,
    method: Option<AuthMethod>,
    finished: bool,
}

impl ActiveStep<'_> {
    pub(super) fn method(&mut self, method: AuthMethod) {
        self.method = Some(method);
        self.report(ProgressStatus::Running);
    }

    pub(super) fn finish<T, E>(self, result: Result<T, E>) -> Result<T, E> {
        self.end(if result.is_ok() {
            ProgressStatus::Succeeded
        } else {
            ProgressStatus::Failed
        });
        result
    }

    pub(super) fn end(mut self, status: ProgressStatus) {
        self.finished = true;
        self.report(status);
    }

    fn report(&self, status: ProgressStatus) {
        self.hop.report(
            self.stage,
            status,
            self.since.elapsed().as_millis() as u64,
            self.method,
            self.from.as_ref(),
        );
    }
}

impl Drop for ActiveStep<'_> {
    fn drop(&mut self) {
        // A handshake timeout drops whichever step is still in flight.
        if !self.finished {
            self.report(ProgressStatus::Failed);
        }
    }
}
