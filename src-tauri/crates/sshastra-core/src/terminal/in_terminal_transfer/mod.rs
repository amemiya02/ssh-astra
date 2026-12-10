//! In-terminal transfer: files moved through a Terminal's own byte stream by
//! a program on the Host (`tsz` / `sz` send files to this app, `trz` / `rz`
//! receive them), not over SFTP.
//!
//! [`TransferFilter`] is a stage on a remote Terminal's output path, after
//! Shell integration and before the screen, for `trz` / `tsz`. `rz` / `sz`
//! speak binary ZMODEM (`zmodem.rs`, ADR 0007), so they are found earlier,
//! in the shell's raw bytes ([`TransferFilter::raw`]), before charset
//! decoding, tmux view and Shell integration; while one runs it takes the
//! raw bytes. Either way the stage passes output on unchanged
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
//! matches, so a stopped or failed transfer leaves no partial file. A
//! transfer that ends before it answered the program (declined, or a
//! trigger line in a file being shown) gives the output it took back to the
//! screen ([`Step::Finish`]).
//!
//! While Broadcast types into the Terminal
//! ([`TransferFilter::set_broadcasting`]) no transfer starts: the program
//! is told so and ends.

mod text;
pub(crate) mod trigger;
pub(crate) mod trzsz;
mod zmodem;
pub(crate) mod zmodem_frames;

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
use zmodem_frames::{Direction, RawDetected, ZmodemDetector};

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
    /// The transfer is over: show `screen` (its last words), write `input`
    /// to the shell, and pass output to the screen again, starting with
    /// `output` (what came after the transfer in what it took).
    Finish {
        screen: Vec<u8>,
        input: Option<Vec<u8>>,
        output: Vec<u8>,
    },
}

/// What the Terminal does next for a running transfer.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Step {
    /// Bytes for the shell's input.
    Shell(Vec<u8>),
    /// Text for the screen.
    Screen(Vec<u8>),
    /// The transfer is over: write `input` to the shell, then pass `output`
    /// on as screen output again (it may hold another trigger). `output` is
    /// what the transfer was handed before it answered the program: a
    /// program sends nothing before its answer, so that output was never
    /// protocol (a trigger line shown by `cat`, and what followed it).
    /// With `raw`, `output` is raw shell output (a ZMODEM transfer's) for
    /// the whole output path, else screen output for the screen. `screen`
    /// goes to the screen first, in the same step, so keys typed once it
    /// shows reach the shell.
    Finish {
        screen: Vec<u8>,
        input: Option<Vec<u8>>,
        output: Vec<u8>,
        raw: bool,
    },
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
    /// Finds `rz` / `sz` in the raw shell output ([`raw`](Self::raw)).
    zmodem: ZmodemDetector,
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
    /// The output handed over while the transfer has not answered the
    /// program, for the screen should it end without answering it (it was
    /// turned down); `None` once it has.
    unanswered: Option<Vec<u8>>,
    /// A ZMODEM transfer, which takes raw shell output.
    raw: bool,
}

impl TransferFilter {
    fn new(end: Arc<dyn LocalEnd>) -> Self {
        Self {
            end,
            detector: Detector::default(),
            zmodem: ZmodemDetector::default(),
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
        if let Some(active) = &mut self.active {
            // A ZMODEM transfer has the raw output; this is from before it.
            if active.raw {
                return bytes;
            }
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

    /// Takes the shell's next raw output, before it is decoded or reaches
    /// tmux view, and returns what of it goes on that way: everything,
    /// unless `rz` / `sz` start a ZMODEM transfer, which takes the raw
    /// bytes from its first header until it ends. `replaying` output never
    /// starts one (its framing is dropped), and in `tmux` view none starts.
    pub(crate) fn raw(&mut self, bytes: Vec<u8>, replaying: bool, tmux: bool) -> Vec<u8> {
        if let Some(active) = &mut self.active {
            if active.raw {
                active.send_output(bytes);
                return Vec::new();
            }
            return bytes;
        }
        match self.zmodem.feed(bytes, replaying, !tmux) {
            RawDetected::Plain(bytes) => bytes,
            RawDetected::Start {
                before,
                direction,
                header,
                after,
            } => {
                self.start_zmodem(direction, header, after);
                before
            }
        }
    }

    /// Raw output held back as a possible ZMODEM header, for the output
    /// path: the shell's output stops here.
    pub(crate) fn take_raw_held(&mut self) -> Vec<u8> {
        self.zmodem.take_held()
    }

    /// A transfer has the Terminal's input and output.
    pub(crate) fn is_active(&self) -> bool {
        self.active.is_some()
    }

    /// The transfer is behind on the output given to it, or holds as much
    /// as it may while it waits for an answer: stop reading the shell until
    /// [`next`](Self::next) has more.
    pub(crate) fn is_backlogged(&self) -> bool {
        self.active.as_ref().is_some_and(|active| {
            active.backlog.full()
                || active
                    .unanswered
                    .as_ref()
                    .is_some_and(|held| held.len() > Backlog::LIMIT)
        })
    }

    /// The running transfer's next request, or `None` once a backlog
    /// ([`is_backlogged`](Self::is_backlogged)) has drained. Cancel safe;
    /// never resolves while no transfer runs.
    pub(crate) async fn next(&mut self) -> Option<Step> {
        let Some(active) = &mut self.active else {
            return std::future::pending().await;
        };
        let backlog = Arc::clone(&active.backlog);
        let drained = backlog.drained.notified();
        tokio::pin!(drained);
        drained.as_mut().enable();
        let action = tokio::select! {
            action = active.actions.recv() => action.unwrap_or(Action::Finish {
                screen: Vec::new(),
                input: None,
                output: Vec::new(),
            }),
            () = drained => return None,
        };
        Some(match action {
            Action::Shell(input) => {
                // The program is answered: what it was handed is protocol.
                active.unanswered = None;
                Step::Shell(input)
            }
            Action::Screen(text) => Step::Screen(text),
            Action::Finish {
                screen,
                input,
                output,
            } => {
                let active = self.active.take().expect("a transfer runs");
                let raw = active.raw;
                let mut unanswered = active.unanswered.unwrap_or_default();
                if raw {
                    // What the program sent while it waited, less the
                    // headers it repeated, which would start it again.
                    unanswered = zmodem_frames::without_start_headers(&unanswered);
                    self.zmodem.ended();
                }
                unanswered.extend(output);
                self.end.running(false);
                Step::Finish {
                    screen,
                    input,
                    output: unanswered,
                    raw,
                }
            }
        })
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
            self.zmodem = ZmodemDetector::default();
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
        let mut active = Active {
            input,
            actions,
            backlog: Arc::default(),
            unanswered: Some(Vec::new()),
            raw: false,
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

    fn start_zmodem(&mut self, direction: Direction, header: Vec<u8>, after: Vec<u8>) {
        let (input, inputs) = mpsc::unbounded_channel();
        let (actions_tx, actions) = mpsc::unbounded_channel();
        let mut active = Active {
            input,
            actions,
            backlog: Arc::default(),
            unanswered: Some(Vec::new()),
            raw: true,
        };
        if !after.is_empty() {
            active.send_output(after);
        }
        let plan = self.plan(match direction {
            Direction::Download => Mode::Send,
            Direction::Upload => Mode::Receive,
        });
        let session = zmodem::Session::new(
            inputs,
            actions_tx,
            Arc::clone(&active.backlog),
            Arc::clone(&self.cols),
            Arc::clone(&self.end),
            header,
        );
        tokio::spawn(session.run(direction, plan));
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
    fn send_output(&mut self, bytes: Vec<u8>) {
        if let Some(held) = &mut self.unanswered {
            held.extend_from_slice(&bytes);
        }
        self.backlog.add(bytes.len());
        if self.input.send(Input::Output(bytes)).is_err() {
            // The transfer has ended; its Finish is on the way.
            self.backlog.bytes.store(0, Ordering::Release);
        }
    }
}

/// Whether the Host of `connection` has the upload program (`trz`), asked
/// with one bounded command.
pub async fn upload_available(connection: &crate::ssh::Connection) -> bool {
    let limits = crate::ssh::ExecLimits::within(Duration::from_secs(5)).with_output_limit(4096);
    connection
        .exec("command -v trz >/dev/null 2>&1", limits)
        .await
        .is_ok_and(|output| output.status == 0)
}

/// Waits for `future`, dropping shell output meanwhile until the user answers
/// or the transfer stops/loses its connection.
async fn while_waiting<T>(
    inputs: &mut mpsc::UnboundedReceiver<Input>,
    backlog: &Backlog,
    connected: &mut bool,
    future: impl std::future::Future<Output = T>,
) -> trzsz::Outcome<T> {
    tokio::pin!(future);
    loop {
        tokio::select! {
            result = &mut future => return Ok(result),
            input = inputs.recv() => match input {
                None => return Err(trzsz::Failure::Closed),
                Some(Input::Output(bytes)) => backlog.take(bytes.len()),
                Some(Input::Stop) => return Err(trzsz::Failure::Stopped),
                Some(Input::Lost) => {
                    *connected = false;
                    return Err(trzsz::Failure::Interrupted);
                }
                Some(Input::Resumed) => {}
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use tokio::sync::oneshot;

    /// Answers the download question when the test says so.
    struct Asking(Mutex<Option<oneshot::Receiver<DownloadAnswer>>>);

    impl LocalEnd for Asking {
        fn fs(&self) -> Arc<dyn LocalFs> {
            Arc::new(crate::files::DiskFs)
        }

        fn accept_download(&self) -> BoxFuture<'static, DownloadAnswer> {
            let answer = self.0.lock().unwrap().take().expect("asked once");
            Box::pin(async move { answer.await.unwrap_or(DownloadAnswer::Decline) })
        }

        fn download_directory(&self) -> BoxFuture<'static, Option<PathBuf>> {
            panic!("no folder is asked for a declined download")
        }
    }

    fn asking() -> (TransferFilter, oneshot::Sender<DownloadAnswer>) {
        let (answer, asked) = oneshot::channel();
        let end = Arc::new(Asking(Mutex::new(Some(asked))));
        (TransferFilter::new(end), answer)
    }

    const TRIGGER: &[u8] = b"::TRZSZ:TRANSFER:S:1.2.0:1764380000000:0\r\n";

    async fn finish(filter: &mut TransferFilter) -> (Option<Vec<u8>>, Vec<u8>) {
        loop {
            match filter.next().await {
                Some(Step::Finish { input, output, .. }) => return (input, output),
                Some(step) => panic!("a declined download sends nothing: {step:?}"),
                None => {}
            }
        }
    }

    #[tokio::test]
    async fn a_declined_download_shows_the_output_it_was_handed() {
        let (mut filter, answer) = asking();
        // A trigger line shown by `cat`, with what the shell printed after it.
        let shown = filter.output([b"before\r\n", TRIGGER, b"shown-42\r\n"].concat(), false);
        assert_eq!(shown, b"before\r\n");
        assert!(filter.output(b"$ ".to_vec(), false).is_empty());

        answer.send(DownloadAnswer::Decline).unwrap();
        let (input, output) = finish(&mut filter).await;

        assert!(input.is_some_and(|input| input.starts_with(b"#ACT:")));
        assert_eq!(output, b"shown-42\r\n$ ");
        assert!(!filter.is_active());
        assert_eq!(filter.output(b"next".to_vec(), false), b"next");
    }

    /// The header `sz` starts with.
    fn zrqinit() -> Vec<u8> {
        let mut sender = zmodem2::Sender::new().unwrap();
        match sender.poll() {
            zmodem2::Action::WriteWire(bytes) => bytes.to_vec(),
            action => panic!("{action:?}"),
        }
    }

    async fn finish_raw(filter: &mut TransferFilter) -> (Vec<u8>, Option<Vec<u8>>, Vec<u8>, bool) {
        loop {
            match filter.next().await {
                Some(Step::Finish {
                    screen,
                    input,
                    output,
                    raw,
                }) => return (screen, input, output, raw),
                Some(Step::Screen(_)) | None => {}
                Some(step) => panic!("a declined download answers nothing: {step:?}"),
            }
        }
    }

    #[tokio::test]
    async fn a_declined_sz_cancels_it_and_gives_back_its_output_without_headers() {
        let (mut filter, answer) = asking();
        let chunk = [b"$ sz a\r\nrz\r".as_slice(), &zrqinit(), b"waited "].concat();
        assert_eq!(filter.raw(chunk, false, false), b"$ sz a\r\n");
        assert!(filter.is_active());
        // The program sends its header again while the user decides.
        let again = [zrqinit().as_slice(), b"$ "].concat();
        assert!(filter.raw(again, false, false).is_empty());

        answer.send(DownloadAnswer::Decline).unwrap();
        let (screen, input, output, raw) = finish_raw(&mut filter).await;

        assert_eq!(screen, b"Cancelled\r\n");

        assert_eq!(input.as_deref(), Some(zmodem_frames::ABORT.as_slice()));
        assert_eq!(output, b"waited $ ");
        assert!(raw);
        // A header it sent before it read the cancel starts nothing.
        let late = [zrqinit().as_slice(), b"next"].concat();
        assert_eq!(filter.raw(late, false, false), b"next");
        assert!(!filter.is_active());
    }

    #[tokio::test]
    async fn no_zmodem_transfer_starts_in_tmux_view_or_from_replayed_output() {
        let (mut filter, _answer) = asking();
        let chunk = [b"rz\r".as_slice(), &zrqinit()].concat();
        assert_eq!(filter.raw(chunk.clone(), false, true), chunk);
        assert!(filter.raw(chunk, true, false).is_empty());
        assert!(!filter.is_active());
    }

    #[tokio::test]
    async fn output_after_the_answer_but_before_the_finish_is_shown_too() {
        let (mut filter, answer) = asking();
        assert!(filter.output(TRIGGER.to_vec(), false).is_empty());
        answer.send(DownloadAnswer::Decline).unwrap();
        // The transfer has sent its Finish (or is about to) and takes no
        // more output; the Terminal has not handled that Finish yet.
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(filter.output(b"late".to_vec(), false).is_empty());

        let (_, output) = finish(&mut filter).await;

        assert_eq!(output, b"late");
    }
}
