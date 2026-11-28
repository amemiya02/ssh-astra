//! In-terminal transfer: files moved through a Terminal's own byte stream by
//! a program on the Host (`tsz` sends files to this app, `trz` receives
//! them), not over SFTP.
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
//! The local side ([`LocalEnd`]) chooses where files go and which are sent,
//! reads and writes them through [`LocalFs`], and words what the Terminal
//! shows ([`TransferText`]). An upload reads only the files and folders the
//! user picked or dropped ([`TransferFilter::queue_upload`]), never ones the
//! Host names. A download starts only once the user accepts it
//! ([`LocalEnd::accept_download`]) and writes only into the folder it names,
//! under names cleaned of path separators and control characters; a file
//! already there is never replaced (the new one gets a free name). Each file
//! is staged beside its destination and published once its checksum
//! matches, so a stopped or failed transfer leaves no partial file.
//!
//! While Broadcast types into the Terminal
//! ([`TransferFilter::set_broadcasting`]) no transfer starts: the program
//! is told so and ends.

mod text;
mod trigger;
mod trzsz;

use std::fmt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU16, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use tokio::sync::{mpsc, Notify};

use crate::files::LocalFs;
use crate::ssh::BoxFuture;
pub use text::{TransferFailure, TransferText};
use tokio::time::Instant;
use trigger::{Detected, Detector, Mode};

/// Whether to take the files a program on the Host offers to send.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DownloadAnswer {
    Accept,
    /// Not this time (the program prints that the transfer was cancelled).
    Decline,
    /// Never from this Host, as the user chose for it: the program prints
    /// [`TransferText::DownloadsDeclined`].
    Refuse,
}

/// The local side of In-terminal transfers, given by the app.
pub trait LocalEnd: Send + Sync {
    /// The file system downloads are written to.
    fn fs(&self) -> Arc<dyn LocalFs>;
    /// Whether to take the files a program on the Host offers (`tsz`),
    /// asked before anything else of a download: nothing is written, and
    /// no folder asked for, without [`DownloadAnswer::Accept`]. A trigger
    /// line is only output, so it may come from a file being shown rather
    /// than from a program. The default declines.
    fn accept_download(&self) -> BoxFuture<'static, DownloadAnswer> {
        Box::pin(async { DownloadAnswer::Decline })
    }
    /// The folder to save one download's files in, asked for each download
    /// or a default; `None` when the user declines.
    fn download_directory(&self) -> BoxFuture<'static, Option<PathBuf>>;
    /// The files (`folders`: folders) the user picks to upload, with the
    /// system picker; `None` or none when the user declines. The default
    /// declines every upload.
    fn upload_paths(&self, folders: bool) -> BoxFuture<'static, Option<Vec<PathBuf>>> {
        let _ = folders;
        Box::pin(async { None })
    }
    /// `text` in the user's language. The default is English.
    fn text(&self, text: &TransferText) -> String {
        text.english()
    }
    /// A transfer started (`true`) or ended in this Terminal.
    fn running(&self, running: bool) {
        let _ = running;
    }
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

/// Where a transfer's files come from, or why it is turned down.
enum Plan {
    /// Ask the local end (a picker, or the download folder).
    Ask,
    /// Upload these dropped paths without asking.
    Upload(Vec<PathBuf>),
    /// Turn the program down, with this message for it to print.
    Decline(Option<TransferText>),
}

/// Paths dropped on the Terminal, waiting for the `trz` typed for them.
struct QueuedUpload {
    paths: Vec<PathBuf>,
    folders: bool,
    until: Instant,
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
    broadcasting: bool,
    queued: Option<QueuedUpload>,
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
            broadcasting: false,
            queued: None,
        }
    }

    /// How long dropped paths wait for the program typed for them.
    const QUEUED_UPLOAD: Duration = Duration::from_secs(10);

    /// Broadcast types into this Terminal (`true`) or no longer does. While
    /// it does, transfer programs are turned down.
    pub(crate) fn set_broadcasting(&mut self, on: bool) {
        self.broadcasting = on;
    }

    /// Paths the user dropped on the Terminal: the next `trz` started in the
    /// next few seconds uploads them without asking. Returns the command to
    /// type for them (`trz`, or `trz -d` when there are folders), or `None`
    /// while a transfer runs or Broadcast is on.
    pub(crate) fn queue_upload(
        &mut self,
        paths: Vec<PathBuf>,
        folders: bool,
    ) -> Option<&'static [u8]> {
        if self.active.is_some() || self.broadcasting || paths.is_empty() {
            return None;
        }
        self.queued = Some(QueuedUpload {
            paths,
            folders,
            until: Instant::now() + Self::QUEUED_UPLOAD,
        });
        // A leading space keeps it out of most shells' history.
        Some(if folders { b" trz -d\r" } else { b" trz\r" })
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
            self.end.running(false);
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
            if self.active.take().is_some() {
                self.end.running(false);
            }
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
        let plan = self.plan(trigger.mode);
        let session = trzsz::Session::new(
            inputs,
            actions_tx,
            Arc::clone(&active.backlog),
            Arc::clone(&self.cols),
            Arc::clone(&self.end),
        );
        tokio::spawn(session.run(trigger, plan));
        self.active = Some(active);
        self.end.running(true);
    }

    fn plan(&mut self, mode: Mode) -> Plan {
        let queued = self
            .queued
            .take()
            .filter(|queued| Instant::now() < queued.until);
        if self.broadcasting {
            return Plan::Decline(Some(TransferText::DuringBroadcast));
        }
        match (mode, queued) {
            // Files the Host names itself are never read.
            (Mode::ReceiveNamed, _) => Plan::Decline(None),
            (Mode::ReceiveDirectory, Some(queued)) => Plan::Upload(queued.paths),
            (Mode::Receive, Some(queued)) if !queued.folders => Plan::Upload(queued.paths),
            _ => Plan::Ask,
        }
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
