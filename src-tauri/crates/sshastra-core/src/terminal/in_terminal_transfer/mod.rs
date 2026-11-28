//! In-terminal transfer: files moved through a Terminal's own byte stream by
//! a program on the Host (`tsz` sends files to this app), not over SFTP.
//!
//! [`TransferFilter`] is a stage on a remote Terminal's output path, after
//! Shell integration and before the screen. It passes output on unchanged
//! until a transfer program prints its trigger line; from there until the
//! transfer ends or is stopped it takes the Terminal's output and input:
//! protocol bytes go to the transfer, never to the screen, and the screen
//! gets progress text instead. Everything after the screen (the output
//! buffer and its offsets, backpressure, Terminal logs and Recordings) sees
//! only what the screen sees. Ctrl-C stops a transfer; other keys are
//! dropped while it runs.
//!
//! The local side ([`LocalEnd`]) chooses where files go and writes them
//! through [`LocalFs`]. A download writes only into the folder it names,
//! under names cleaned of path separators and control characters; a file
//! already there is never replaced (the new one gets a free name). Each file
//! is staged beside its destination and published once its checksum
//! matches, so a stopped or failed transfer leaves no partial file.

mod trigger;
mod trzsz;

use std::fmt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU16, AtomicUsize, Ordering};
use std::sync::Arc;

use serde::Deserialize;
use tokio::sync::{mpsc, Notify};

use crate::files::LocalFs;
use crate::ssh::BoxFuture;
use trigger::{Detected, Detector};

/// The local side of In-terminal transfers, given by the app.
pub trait LocalEnd: Send + Sync {
    /// The file system downloads are written to.
    fn fs(&self) -> Arc<dyn LocalFs>;
    /// The folder to save one download's files in, asked for each download
    /// or a default; `None` when the user declines.
    fn download_directory(&self) -> BoxFuture<'static, Option<PathBuf>>;
}

/// Whether a remote Terminal runs In-terminal transfers, and with which
/// local end. The default is off: trigger lines are shown like any output.
#[derive(Clone, Default)]
pub struct InTerminalTransfer(Option<Arc<dyn LocalEnd>>);

impl InTerminalTransfer {
    pub fn new(end: Arc<dyn LocalEnd>) -> Self {
        Self(Some(end))
    }

    pub(crate) fn filter(&self) -> Option<TransferFilter> {
        self.0.clone().map(TransferFilter::new)
    }
}

impl PartialEq for InTerminalTransfer {
    fn eq(&self, other: &Self) -> bool {
        match (&self.0, &other.0) {
            (Some(a), Some(b)) => Arc::ptr_eq(a, b),
            (None, None) => true,
            _ => false,
        }
    }
}

impl Eq for InTerminalTransfer {}

impl fmt::Debug for InTerminalTransfer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let state = if self.0.is_some() { "on" } else { "off" };
        write!(f, "InTerminalTransfer({state})")
    }
}

/// The In-terminal transfer settings, kept in the `transfers` section of the
/// settings file.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct InTerminalTransferSettings {
    /// Save downloads here without asking. `None` asks for a folder each time.
    pub in_terminal_download_directory: Option<PathBuf>,
}

impl InTerminalTransferSettings {
    pub const SECTION: &'static str = "transfers";
}

/// What a running transfer asks of its Terminal.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Action {
    /// Bytes for the shell's input.
    Shell(Vec<u8>),
    /// Text for the screen.
    Screen(Vec<u8>),
    /// The transfer is over: write these last bytes to the shell, and pass
    /// output to the screen again.
    Finish(Option<Vec<u8>>),
}

/// What the Terminal hands a running transfer.
enum Input {
    Output(Vec<u8>),
    /// The user pressed Ctrl-C.
    Stop,
    /// The Connection dropped; the shell (a Durable Terminal's) goes on.
    Lost,
    /// The same shell is back.
    Resumed,
}

/// Output handed to a transfer that it has not taken yet.
#[derive(Default)]
struct Backlog {
    bytes: AtomicUsize,
    drained: Notify,
}

impl Backlog {
    /// More than this pauses reading the shell.
    const LIMIT: usize = 4 * 1024 * 1024;

    fn add(&self, bytes: usize) {
        self.bytes.fetch_add(bytes, Ordering::AcqRel);
    }

    fn take(&self, bytes: usize) {
        let before = self.bytes.fetch_sub(bytes, Ordering::AcqRel);
        if before > Self::LIMIT && before - bytes <= Self::LIMIT {
            // A permit, in case the Terminal is not waiting yet.
            self.drained.notify_one();
        }
    }

    fn full(&self) -> bool {
        self.bytes.load(Ordering::Acquire) > Self::LIMIT
    }
}

/// The output-path stage of one remote Terminal; see the module docs.
pub(crate) struct TransferFilter {
    end: Arc<dyn LocalEnd>,
    detector: Detector,
    active: Option<Active>,
    /// The Terminal's width, for progress lines.
    cols: Arc<AtomicU16>,
}

struct Active {
    input: mpsc::UnboundedSender<Input>,
    actions: mpsc::UnboundedReceiver<Action>,
    backlog: Arc<Backlog>,
}

impl TransferFilter {
    fn new(end: Arc<dyn LocalEnd>) -> Self {
        Self {
            end,
            detector: Detector::default(),
            active: None,
            cols: Arc::new(AtomicU16::new(80)),
        }
    }

    /// Takes the next screen output and returns what of it the screen
    /// shows. `replaying` output (a restarted app's replay of a Durable
    /// Terminal) never starts a transfer: its program is long gone.
    pub(crate) fn output(&mut self, bytes: Vec<u8>, replaying: bool) -> Vec<u8> {
        if let Some(active) = &self.active {
            active.send_output(bytes);
            return Vec::new();
        }
        if replaying {
            self.detector.pass(&bytes);
            return bytes;
        }
        match self.detector.feed(bytes) {
            Detected::Plain(bytes) => bytes,
            Detected::Trigger {
                before,
                trigger,
                after,
            } => {
                self.start(trigger, after);
                before
            }
        }
    }

    /// Output held back as a possible trigger line, for the screen: the
    /// shell's output stops here (it ended, or its Connection dropped).
    pub(crate) fn take_held(&mut self) -> Vec<u8> {
        self.detector.take_held()
    }

    /// A transfer has the Terminal's input and output.
    pub(crate) fn is_active(&self) -> bool {
        self.active.is_some()
    }

    /// The transfer is behind on the output given to it: stop reading the
    /// shell until [`drained`](Self::drained).
    pub(crate) fn is_backlogged(&self) -> bool {
        self.active
            .as_ref()
            .is_some_and(|active| active.backlog.full())
    }

    /// The running transfer's next request, or `None` once a backlog
    /// ([`is_backlogged`](Self::is_backlogged)) has drained. Cancel safe;
    /// never resolves while no transfer runs.
    pub(crate) async fn next(&mut self) -> Option<Action> {
        let Some(active) = &mut self.active else {
            return std::future::pending().await;
        };
        let backlog = Arc::clone(&active.backlog);
        let drained = backlog.drained.notified();
        tokio::pin!(drained);
        drained.as_mut().enable();
        let action = tokio::select! {
            action = active.actions.recv() => action.unwrap_or(Action::Finish(None)),
            () = drained => return None,
        };
        if matches!(action, Action::Finish(_)) {
            self.active = None;
        }
        Some(action)
    }

    /// Keys the user typed while a transfer runs: Ctrl-C stops it, the rest
    /// is dropped.
    pub(crate) fn keys(&mut self, bytes: &[u8]) {
        if bytes.contains(&0x03) {
            self.send(Input::Stop);
        }
    }

    /// The Connection dropped. Without `same_shell` the shell is gone and so
    /// is its transfer; a Durable Terminal's transfer waits to be stopped.
    pub(crate) fn connection_lost(&mut self, same_shell: bool) {
        if same_shell {
            self.send(Input::Lost);
        } else {
            self.active = None;
            self.detector = Detector::default();
        }
    }

    /// A Durable Terminal's shell is back after [`connection_lost`](Self::connection_lost).
    pub(crate) fn connection_resumed(&mut self) {
        self.send(Input::Resumed);
    }

    pub(crate) fn resize(&self, cols: u16) {
        self.cols.store(cols, Ordering::Relaxed);
    }

    fn send(&self, input: Input) {
        if let Some(active) = &self.active {
            let _ = active.input.send(input);
        }
    }

    fn start(&mut self, trigger: trigger::Trigger, after: Vec<u8>) {
        let (input, inputs) = mpsc::unbounded_channel();
        let (actions_tx, actions) = mpsc::unbounded_channel();
        let active = Active {
            input,
            actions,
            backlog: Arc::default(),
        };
        if !after.is_empty() {
            active.send_output(after);
        }
        let session = trzsz::Session::new(
            inputs,
            actions_tx,
            Arc::clone(&active.backlog),
            Arc::clone(&self.cols),
        );
        tokio::spawn(session.run(trigger, Arc::clone(&self.end)));
        self.active = Some(active);
    }
}

impl Active {
    fn send_output(&self, bytes: Vec<u8>) {
        self.backlog.add(bytes.len());
        if self.input.send(Input::Output(bytes)).is_err() {
            // The transfer has ended; its Finish is on the way.
            self.backlog.bytes.store(0, Ordering::Release);
        }
    }
}
