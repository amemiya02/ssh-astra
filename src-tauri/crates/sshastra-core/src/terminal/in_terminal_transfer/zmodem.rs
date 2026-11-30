//! `rz` / `sz` (ZMODEM, through the `zmodem2` crate; ADR 0007), this app
//! being the other end: `sz` sends files here (a download), `rz` receives
//! the files picked here (an upload).
//!
//! ZMODEM is binary, so this session takes the shell's raw bytes. A
//! download asks [`LocalEnd::accept_download`] first and the folder next,
//! and only then answers the program: the receiver is created last, since
//! it sends its `ZRINIT` at once. Files are staged and published under free
//! names like any other download (never replacing a file, whatever the
//! Host's flags ask); each is checked against the size in its `ZFILE`.
//! An upload sends files only (no folders), each under 4 GiB; whether a
//! file of the same name on the Host is kept, replaced or renamed is up to
//! `rz` (`-y`, `-E`), and one it skips is reported. `rz` and `sz` print no
//! message of their own here, so the session writes the outcome to the
//! screen.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc;
use tokio::time::Instant;
use zmodem2::{Action as Zmodem, Event, FileInfo, Position};

use super::trzsz::{
    check_folder, clean_name, read_full, sources, stage, with_names, Failure, Outcome, Progress,
    Staged, QUIET_AFTER_STOP,
};
use super::zmodem_frames::{
    escape_line_breaks, hex_headers, text_after_protocol, Direction, ABORT, ZDLE, ZSKIP,
};
use super::{
    Action, Backlog, DownloadAnswer, Input, LocalEnd, Plan, TransferFailure, TransferText,
};
use crate::files::{FileReader, LocalFs};

/// Waiting this long for the program resends the last request.
const RESEND_AFTER: Duration = Duration::from_secs(10);
/// So many resends in a row without an answer fail the transfer.
const MAX_RESENDS: u32 = 3;
/// Bad headers in a row before the transfer fails.
const MAX_ERRORS: u32 = 10;
/// How long to wait for the sender's closing `OO`.
const OVER_AND_OUT: Duration = Duration::from_secs(1);
/// Data subpackets sent per acknowledgement (1 KiB each).
const WINDOW: usize = 128;
/// The largest file ZMODEM offsets reach.
const MAX_SIZE: u64 = u32::MAX as u64;

/// How a transfer ends well: what the screen shows, the last bytes for the
/// shell, and output that came after the transfer, for the screen.
struct Done {
    message: Option<String>,
    input: Option<Vec<u8>>,
    rest: Vec<u8>,
}

/// One running transfer, on a task of its own.
pub(super) struct Session {
    inputs: mpsc::UnboundedReceiver<Input>,
    actions: mpsc::UnboundedSender<Action>,
    backlog: Arc<Backlog>,
    cols: Arc<AtomicU16>,
    end: Arc<dyn LocalEnd>,
    /// Output from the program not yet taken by the protocol.
    pending: Vec<u8>,
    /// The end of the output taken, so a header split across chunks is
    /// still seen.
    seen: Vec<u8>,
    connected: bool,
    line_open: bool,
    /// The Host skipped the file being sent (`ZSKIP`).
    skipped: bool,
}

impl Session {
    pub(super) fn new(
        inputs: mpsc::UnboundedReceiver<Input>,
        actions: mpsc::UnboundedSender<Action>,
        backlog: Arc<Backlog>,
        cols: Arc<AtomicU16>,
        end: Arc<dyn LocalEnd>,
        header: Vec<u8>,
    ) -> Self {
        Self {
            inputs,
            actions,
            backlog,
            cols,
            end,
            pending: header,
            seen: Vec::new(),
            connected: true,
            line_open: false,
            skipped: false,
        }
    }

    pub(super) async fn run(mut self, direction: Direction, plan: Plan) {
        log::info!("In-terminal transfer started protocol=zmodem direction={direction:?}");
        let end = Arc::clone(&self.end);
        let fs = end.fs();
        let mut staged = None;
        let outcome = match (direction, plan) {
            (_, Plan::Decline(text)) => {
                self.declined(text.unwrap_or(TransferText::Cancelled)).await
            }
            (Direction::Download, _) => self.download(fs.as_ref(), &mut staged).await,
            (Direction::Upload, plan) => {
                let picked = match plan {
                    Plan::Upload(paths) => Ok(Some(paths)),
                    _ => self.while_waiting(end.upload_paths(false)).await,
                };
                match picked {
                    Ok(picked) => self.upload(fs.as_ref(), picked.unwrap_or_default()).await,
                    Err(failure) => Err(failure),
                }
            }
        };
        if let Some(staged) = staged.take() {
            staged.discard(fs.as_ref()).await;
        }
        if outcome.is_err() && self.line_open {
            let _ = self.actions.send(Action::Screen(b"\r\n".to_vec()));
        }
        let done = match outcome {
            Ok(done) => done,
            Err(Failure::Closed) => return,
            Err(failure) => {
                let (abort, message) = match failure {
                    Failure::Stopped => (true, TransferText::Stopped),
                    Failure::Interrupted => (true, TransferText::Interrupted),
                    Failure::Remote => (false, TransferText::Failed(TransferFailure::Aborted)),
                    Failure::Local(failure) => (true, TransferText::Failed(failure)),
                    Failure::Closed => unreachable!(),
                };
                match self.stop(abort).await {
                    Ok(rest) => Done {
                        message: Some(end.text(&message)),
                        input: None,
                        rest,
                    },
                    Err(_) => return,
                }
            }
        };
        let screen = done
            .message
            .map(|message| format!("{message}\r\n").into_bytes())
            .unwrap_or_default();
        let _ = self.actions.send(Action::Finish {
            screen,
            input: done.input,
            output: done.rest,
        });
    }

    /// Receives the files `sz` sends.
    async fn download(&mut self, fs: &dyn LocalFs, staged: &mut Option<Staged>) -> Outcome<Done> {
        let end = Arc::clone(&self.end);
        match self.while_waiting(end.accept_download()).await? {
            DownloadAnswer::Accept => {}
            DownloadAnswer::Decline => return self.declined(TransferText::Cancelled).await,
            DownloadAnswer::Refuse => return self.declined(TransferText::DownloadsDeclined).await,
        }
        let Some(folder) = self.while_waiting(end.download_directory()).await? else {
            return self.declined(TransferText::Cancelled).await;
        };
        let folder = check_folder(fs, folder).await?;
        let mut receiver = zmodem2::Receiver::with_flow_control(0, true).map_err(protocol)?;
        receiver.set_manual_file_accept(true);
        let mut saved = Vec::new();
        let mut file: Option<(String, Option<u64>, u64, Progress)> = None;
        let mut resends = 0;
        let mut errors = 0;
        // The session is over once its last bytes (`ZFIN`, `OO`) are out:
        // the event comes before them.
        let mut completed = false;
        loop {
            match receiver.poll() {
                Zmodem::WriteWire(bytes) => {
                    let bytes = bytes.to_vec();
                    receiver.wire_written(bytes.len());
                    self.send(bytes)?;
                }
                Zmodem::WriteFile(bytes) => {
                    let bytes = bytes.to_vec();
                    let writer = &mut staged.as_mut().ok_or_else(|| protocol(()))?.writer;
                    writer.write_all(&bytes).await?;
                    receiver.file_written(bytes.len()).map_err(protocol)?;
                    if let Some((_, _, received, progress)) = &mut file {
                        *received += bytes.len() as u64;
                        let received = *received;
                        self.show_progress(progress, received, false);
                    }
                }
                Zmodem::Event(Event::FileStarted(info)) => {
                    let name = clean_name(&String::from_utf8_lossy(last_component(info.name)));
                    let size = info.size.map(|size| u64::from(size.get()));
                    let (path, writer) = stage(fs, &folder, &name).await?;
                    *staged = Some(Staged { path, writer });
                    receiver.accept_file_at(0).map_err(protocol)?;
                    let progress = Progress::new(&name, size.unwrap_or(0));
                    file = Some((name, size, 0, progress));
                }
                Zmodem::Event(Event::FileCompleted) => {
                    let (name, size, received, mut progress) =
                        file.take().ok_or_else(|| protocol(()))?;
                    let staging = staged.take().ok_or_else(|| protocol(()))?;
                    if size.is_some_and(|size| size != received) {
                        staging.discard(fs).await;
                        return Err(Failure::Local(TransferFailure::Protocol));
                    }
                    let name = staging.publish(fs, &folder, &name).await?;
                    self.show_progress(&mut progress, received, true);
                    saved.push(name);
                }
                Zmodem::Event(Event::SessionCompleted) => completed = true,
                Zmodem::Event(Event::Aborted) => return Err(Failure::Remote),
                Zmodem::Idle if completed => break,
                Zmodem::Idle => {
                    if !self.pending.is_empty() {
                        match receiver.submit_wire(&self.pending) {
                            Ok(taken) if taken > 0 => {
                                self.take_pending(taken);
                                errors = 0;
                                continue;
                            }
                            Ok(_) => {}
                            Err(error) => {
                                self.bad_input(&mut errors, error)?;
                                continue;
                            }
                        }
                    }
                    if self.wait_for_output().await? {
                        resends = 0;
                    } else {
                        resends += 1;
                        if resends > MAX_RESENDS {
                            return Err(Failure::Local(TransferFailure::Timeout));
                        }
                        receiver.timeout().map_err(protocol)?;
                    }
                }
                // Reading files is the sender's, writing them the receiver's.
                _ => {}
            }
        }
        let rest = self.over_and_out().await?;
        let header = end.text(&TransferText::Saved {
            count: saved.len(),
            folder: folder.display().to_string(),
        });
        Ok(Done {
            message: Some(with_names(header, &saved)),
            input: None,
            rest,
        })
    }

    /// Sends the picked files to `rz`.
    async fn upload(&mut self, fs: &dyn LocalFs, picked: Vec<PathBuf>) -> Outcome<Done> {
        if picked.is_empty() {
            return self.declined(TransferText::Cancelled).await;
        }
        let sources = sources(fs, &picked, false).await?;
        if let Some(big) = sources.iter().find(|source| source.size >= MAX_SIZE) {
            return Err(Failure::Local(TransferFailure::TooLarge {
                path: big.path.display().to_string(),
            }));
        }
        let mut sender = zmodem2::Sender::new().map_err(protocol)?;
        sender.set_streaming_window(WINDOW);
        let mut next = sources.iter();
        let mut current = next.next().expect("one file at least");
        start_file(&mut sender, current)?;
        let mut reader: Option<(FileReader, u64)> = None;
        let mut progress = Progress::new(&shown_name(current), current.size);
        let mut buffer = vec![0; 1024];
        let mut sent = Vec::new();
        let mut resends = 0;
        let mut errors = 0;
        // The session is over once its last bytes (`ZFIN`, `OO`) are out:
        // the event comes before them.
        let mut completed = false;
        loop {
            match sender.poll() {
                Zmodem::WriteWire(bytes) => {
                    let bytes = bytes.to_vec();
                    sender.wire_written(bytes.len());
                    self.send(escape_line_breaks(&bytes))?;
                }
                Zmodem::ReadFile { offset, max_len } => {
                    let offset = u64::from(offset.get());
                    let at = match &mut reader {
                        Some((reader, at)) if *at == offset => (reader, at),
                        _ => {
                            let opened = fs.open_read_at(&current.path, offset).await?;
                            let (reader, at) = reader.insert((opened, offset));
                            (reader, at)
                        }
                    };
                    let want =
                        max_len.min(usize::try_from(current.size - offset).unwrap_or(max_len));
                    let data = read_full(at.0, &mut buffer[..want]).await?;
                    if data.len() < want || want == 0 {
                        return Err(Failure::Local(TransferFailure::Changed {
                            path: current.path.display().to_string(),
                        }));
                    }
                    *at.1 += data.len() as u64;
                    let done = *at.1;
                    sender.submit_file(data).map_err(protocol)?;
                    self.show_progress(&mut progress, done, false);
                }
                Zmodem::Event(Event::FileCompleted) => {
                    let name = shown_name(current);
                    if std::mem::take(&mut self.skipped) {
                        if self.line_open {
                            let _ = self.actions.send(Action::Screen(b"\r\n".to_vec()));
                            self.line_open = false;
                        }
                        let text = self.end.text(&TransferText::Skipped { name });
                        let _ = self
                            .actions
                            .send(Action::Screen(format!("{text}\r\n").into_bytes()));
                    } else {
                        self.show_progress(&mut progress, current.size, true);
                        sent.push(name);
                    }
                    reader = None;
                    match next.next() {
                        Some(source) => {
                            current = source;
                            progress = Progress::new(&shown_name(current), current.size);
                            start_file(&mut sender, current)?;
                        }
                        None => sender.finish().map_err(protocol)?,
                    }
                }
                Zmodem::Event(Event::SessionCompleted) => completed = true,
                Zmodem::Event(Event::Aborted) => return Err(Failure::Remote),
                Zmodem::Idle if completed => break,
                Zmodem::Idle => {
                    if !self.pending.is_empty() {
                        match sender.submit_wire(&self.pending) {
                            Ok(taken) if taken > 0 => {
                                self.take_pending(taken);
                                errors = 0;
                                continue;
                            }
                            Ok(_) => {}
                            Err(error) => {
                                self.bad_input(&mut errors, error)?;
                                continue;
                            }
                        }
                    }
                    if self.wait_for_output().await? {
                        resends = 0;
                    } else {
                        resends += 1;
                        if resends > MAX_RESENDS {
                            return Err(Failure::Local(TransferFailure::Timeout));
                        }
                        sender.timeout().map_err(protocol)?;
                    }
                }
                // Reading files is the sender's, writing them the receiver's.
                _ => {}
            }
        }
        let rest = std::mem::take(&mut self.pending);
        let rest = rest
            .iter()
            .position(|&b| !matches!(b, b'\r' | b'\n' | 0x8a | 0x8d | 0x11))
            .map_or_else(Vec::new, |start| rest[start..].to_vec());
        let header = self.end.text(&TransferText::Sent { count: sent.len() });
        Ok(Done {
            message: Some(with_names(header, &sent)),
            input: None,
            rest,
        })
    }

    /// A transfer turned down before it began: the program is cancelled, and
    /// its answer to the cancel (lrzsz sends CANs and backspaces of its own)
    /// is dropped with the rest of the protocol before the screen gets the
    /// output back.
    async fn declined(&mut self, text: TransferText) -> Outcome<Done> {
        // What is pending is the start header, protocol only.
        self.pending.clear();
        let rest = self.stop(true).await?;
        Ok(Done {
            message: Some(self.end.text(&text)),
            input: None,
            rest,
        })
    }

    /// Drops `taken` bytes of the pending output, which the protocol took.
    fn take_pending(&mut self, taken: usize) {
        self.pending.drain(..taken);
    }

    /// A header that failed its check: the protocol asked for it again, and
    /// what was pending is dropped (how much was taken is not known).
    fn bad_input(&mut self, errors: &mut u32, error: zmodem2::Error) -> Outcome<()> {
        use zmodem2::Error as E;
        log::warn!("ZMODEM input rejected: {error}");
        self.pending.clear();
        *errors += 1;
        match error {
            E::UnexpectedCrc16
            | E::UnexpectedCrc32
            | E::MalformedHeader
            | E::MalformedFrame(_)
            | E::MalformedEncoding(_)
            | E::MalformedPacket(_)
                if *errors <= MAX_ERRORS =>
            {
                Ok(())
            }
            _ => Err(Failure::Local(TransferFailure::Protocol)),
        }
    }

    /// Waits for more output from the program; `false` when none came for
    /// [`RESEND_AFTER`].
    async fn wait_for_output(&mut self) -> Outcome<bool> {
        let deadline = Instant::now() + RESEND_AFTER;
        loop {
            tokio::select! {
                () = tokio::time::sleep_until(deadline) => return Ok(false),
                input = self.inputs.recv() => match input {
                    None => return Err(Failure::Closed),
                    Some(Input::Output(bytes)) => {
                        self.backlog.take(bytes.len());
                        self.take_output(&bytes);
                        return Ok(true);
                    }
                    Some(Input::Stop) => return Err(Failure::Stopped),
                    Some(Input::Lost) => {
                        self.connected = false;
                        return Err(Failure::Interrupted);
                    }
                    Some(Input::Resumed) => {}
                },
            }
        }
    }

    /// Adds output to what the protocol has to take, noting a `ZSKIP`.
    fn take_output(&mut self, bytes: &[u8]) {
        let tail = self.seen.len();
        self.seen.extend_from_slice(bytes);
        if hex_headers(&self.seen)
            .iter()
            .any(|&(_, end, kind)| kind == ZSKIP && end > tail)
        {
            self.skipped = true;
        }
        let keep = self.seen.len().saturating_sub(24);
        self.seen.drain(..keep);
        self.pending.extend_from_slice(bytes);
    }

    /// Waits for `future`, dropping output meanwhile: the program only
    /// repeats its first header until it is answered, and should the
    /// transfer be turned down the filter shows what it said around that.
    async fn while_waiting<T>(
        &mut self,
        future: impl std::future::Future<Output = T>,
    ) -> Outcome<T> {
        tokio::pin!(future);
        loop {
            tokio::select! {
                result = &mut future => return Ok(result),
                input = self.inputs.recv() => match input {
                    None => return Err(Failure::Closed),
                    Some(Input::Output(bytes)) => self.backlog.take(bytes.len()),
                    Some(Input::Stop) => return Err(Failure::Stopped),
                    Some(Input::Lost) => {
                        self.connected = false;
                        return Err(Failure::Interrupted);
                    }
                    Some(Input::Resumed) => {}
                },
            }
        }
    }

    /// After a finished download: takes output up to the sender's closing
    /// `OO`; what follows is for the screen.
    async fn over_and_out(&mut self) -> Outcome<Vec<u8>> {
        let deadline = Instant::now() + OVER_AND_OUT;
        loop {
            if let Some(at) = self.pending.windows(2).position(|pair| pair == b"OO") {
                return Ok(self.pending.split_off(at + 2));
            }
            tokio::select! {
                () = tokio::time::sleep_until(deadline) => {
                    return Ok(text_after_protocol(&std::mem::take(&mut self.pending)));
                }
                input = self.inputs.recv() => match input {
                    None => return Err(Failure::Closed),
                    Some(Input::Output(bytes)) => {
                        self.backlog.take(bytes.len());
                        self.pending.extend_from_slice(&bytes);
                    }
                    // The files are saved; the program is done.
                    Some(Input::Stop | Input::Lost | Input::Resumed) => {
                        return Ok(Vec::new());
                    }
                },
            }
        }
    }

    /// Ends a transfer that did not finish: tells the program (`abort`, once
    /// the Connection is up), then drops output until it is quiet and no
    /// longer holds protocol. Returns the text that came after the protocol.
    async fn stop(&mut self, abort: bool) -> Outcome<Vec<u8>> {
        let mut aborted = !abort;
        if !aborted && self.connected {
            self.send(ABORT.to_vec())?;
            aborted = true;
        }
        let mut kept = text_after(std::mem::take(&mut self.pending));
        let quiet = QUIET_AFTER_STOP;
        let mut until = Instant::now() + quiet;
        loop {
            tokio::select! {
                () = tokio::time::sleep_until(until), if self.connected => {
                    return Ok(text_after_protocol(&kept));
                }
                input = self.inputs.recv() => match input {
                    None => return Err(Failure::Closed),
                    Some(Input::Output(bytes)) => {
                        self.backlog.take(bytes.len());
                        if bytes.contains(&ZDLE) {
                            kept = text_after(bytes);
                        } else {
                            kept.extend_from_slice(&bytes);
                        }
                        until = Instant::now() + quiet;
                    }
                    Some(Input::Lost) => self.connected = false,
                    Some(Input::Resumed) => {
                        self.connected = true;
                        if !aborted {
                            self.send(ABORT.to_vec())?;
                            aborted = true;
                        }
                        until = Instant::now() + quiet;
                    }
                    Some(Input::Stop) => {}
                },
            }
        }
    }

    fn send(&self, bytes: Vec<u8>) -> Outcome<()> {
        self.actions
            .send(Action::Shell(bytes))
            .map_err(|_| Failure::Closed)
    }

    fn show_progress(&mut self, progress: &mut Progress, done: u64, finished: bool) {
        let cols = usize::from(self.cols.load(Ordering::Relaxed));
        if let Some(text) = progress.line(done, finished, cols, self.end.as_ref()) {
            self.line_open = !finished;
            let _ = self.actions.send(Action::Screen(text.into_bytes()));
        }
    }
}

/// Bytes after the last ZMODEM escape in `bytes`.
fn text_after(bytes: Vec<u8>) -> Vec<u8> {
    match bytes.iter().rposition(|&b| b == ZDLE) {
        Some(at) => bytes[at + 1..].to_vec(),
        None => bytes,
    }
}

fn start_file(sender: &mut zmodem2::Sender, source: &super::trzsz::Source) -> Outcome<()> {
    let name = shown_name(source);
    let size = u32::try_from(source.size).map_err(|_| {
        Failure::Local(TransferFailure::TooLarge {
            path: source.path.display().to_string(),
        })
    })?;
    sender
        .start_file(FileInfo::new(name.as_bytes(), Some(Position::new(size))))
        .map_err(protocol)
}

fn shown_name(source: &super::trzsz::Source) -> String {
    source.names.last().cloned().unwrap_or_default()
}

/// The file name after the last `/` (`sz -f` sends the whole path).
fn last_component(name: &[u8]) -> &[u8] {
    match name.iter().rposition(|&b| b == b'/') {
        Some(at) if at + 1 < name.len() => &name[at + 1..],
        _ => name,
    }
}

fn protocol<E: std::fmt::Debug>(error: E) -> Failure {
    log::warn!("ZMODEM failed: {error:?}");
    Failure::Local(TransferFailure::Protocol)
}
