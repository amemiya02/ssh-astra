//! The transfer protocol of `trz` / `tsz`, this app being the client.
//!
//! Messages are lines `#TYPE:payload\n`. Strings and binary payloads are
//! zlib-compressed and then base64-encoded; numbers are decimal. After the
//! trigger the client sends `ACT` (accept or decline, and what it supports)
//! and the program answers with `CFG`. The sending side then sends `NUM`
//! files, each as `NAME`, `SIZE`, `DATA` chunks and `MD5`; the receiving
//! side confirms every message with `SUCC` (echoing the number or digest,
//! or answering a name with the name it saved under), and the client ends
//! with `EXIT`. A download (`tsz`) prints the client's `EXIT` message, an
//! upload (`trz`) its own. In folder mode (`trz -d`) each `NAME` is JSON
//! `{"path_id", "path_name", "is_dir", ...}`: the index of the picked path
//! it belongs to and its path from there, folders before their contents
//! and without `SIZE` or data. `FAIL` / `fail` from either side ends a
//! transfer with a message the program prints (`FAIL` with a trace, so
//! this client sends `fail`). This client speaks protocol 1 (one
//! confirmation per chunk) in base64 mode, so protocol bytes are printable
//! ASCII.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use serde::Deserialize;
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc;
use tokio::time::Instant;

use super::trigger::{Mode, Trigger};
use super::{
    Action, Backlog, DownloadAnswer, Input, LocalEnd, Plan, TransferFailure, TransferText,
};
use crate::files::{FileKind, FileReader, FileWriter, FsError, LocalFs};

const PROTOCOL: u32 = 1;
/// The longest line taken: a full chunk, compressed and encoded, plus room.
const MAX_LINE: usize = MAX_CHUNK / 3 * 4 + 64 * 1024;
/// The most data one `DATA` line may carry.
const MAX_CHUNK: usize = 32 * 1024 * 1024;
/// How long to wait for the program before the transfer's own timeout is known.
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(20);
/// After a failure, output is dropped until it pauses this long.
pub(super) const QUIET_AFTER_FAILURE: Duration = Duration::from_millis(100);
/// After a stop, output is dropped until it pauses this long (at least).
pub(super) const QUIET_AFTER_STOP: Duration = Duration::from_millis(500);
const PROGRESS_INTERVAL: Duration = Duration::from_millis(200);
/// The first chunk an upload sends; each fast one doubles the next.
const FIRST_UPLOAD_CHUNK: usize = 4 * 1024;
/// The largest chunk an upload sends.
const MAX_UPLOAD_CHUNK: usize = 1024 * 1024;
/// A chunk confirmed faster than this lets the next one be twice as big.
const FAST_CHUNK: Duration = Duration::from_millis(500);

/// Why a transfer did not end with `EXIT`.
#[derive(Debug)]
pub(super) enum Failure {
    /// Something failed here; the program is told why.
    Local(TransferFailure),
    /// The user stopped it.
    Stopped,
    /// A Durable Terminal's Connection dropped during it.
    Interrupted,
    /// The program failed or ended it; it prints its own message.
    Remote,
    /// The Terminal went away.
    Closed,
}

pub(super) type Outcome<T> = Result<T, Failure>;

impl From<FsError> for Failure {
    fn from(error: FsError) -> Self {
        Failure::Local(error.into())
    }
}

impl From<std::io::Error> for Failure {
    fn from(error: std::io::Error) -> Self {
        Failure::Local(error.into())
    }
}

/// The program's `CFG`.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Config {
    quiet: bool,
    binary: bool,
    directory: bool,
    /// Seconds to wait for the other side; 0 waits forever.
    timeout: Option<u64>,
    protocol: Option<u32>,
    tmux_output_junk: bool,
    /// The largest chunk the program takes.
    bufsize: Option<u64>,
}

/// One running transfer, on a task of its own.
pub(super) struct Session {
    inputs: mpsc::UnboundedReceiver<Input>,
    actions: mpsc::UnboundedSender<Action>,
    backlog: Arc<Backlog>,
    cols: Arc<AtomicU16>,
    end: Arc<dyn LocalEnd>,
    /// Received bytes not yet taken as lines; the first `scanned` hold no newline.
    received: Vec<u8>,
    scanned: usize,
    connected: bool,
    timeout: Option<Duration>,
    /// Lines may carry terminal output before their `#` (tmux).
    junk: bool,
    quiet: bool,
    /// A progress line is drawn without its line end.
    line_open: bool,
    /// The longest a chunk took, which bounds the output still on its way
    /// after a stop.
    slowest_chunk: Duration,
    /// The last line sent, without its line end: until the program turns
    /// the terminal's echo off, the terminal may echo it back.
    last_sent: Vec<u8>,
}

/// A file being received, staged beside its destination.
pub(super) struct Staged {
    pub(super) path: PathBuf,
    pub(super) writer: FileWriter,
}

impl Session {
    pub(super) fn new(
        inputs: mpsc::UnboundedReceiver<Input>,
        actions: mpsc::UnboundedSender<Action>,
        backlog: Arc<Backlog>,
        cols: Arc<AtomicU16>,
        end: Arc<dyn LocalEnd>,
    ) -> Self {
        Self {
            inputs,
            actions,
            backlog,
            cols,
            end,
            received: Vec::new(),
            scanned: 0,
            connected: true,
            timeout: Some(DEFAULT_TIMEOUT),
            junk: false,
            quiet: false,
            line_open: false,
            slowest_chunk: Duration::ZERO,
            last_sent: Vec::new(),
        }
    }

    pub(super) async fn run(mut self, trigger: Trigger, plan: Plan) {
        log::info!(
            "In-terminal transfer started mode={:?} programVersion={}",
            trigger.mode,
            trigger.version
        );
        let end = Arc::clone(&self.end);
        let fs = end.fs();
        let mut staged = None;
        let outcome = match (trigger.mode, plan) {
            // The program prints the message, or "Cancelled".
            (_, Plan::Decline(Some(text))) => {
                Ok(Some(line("fail", &encode(end.text(&text).as_bytes()))))
            }
            (_, Plan::Decline(None)) | (Mode::ReceiveNamed, _) => {
                Ok(Some(action_line(false, false)))
            }
            (Mode::Send, _) => self.download(end.as_ref(), fs.as_ref(), &mut staged).await,
            (Mode::Receive | Mode::ReceiveDirectory, plan) => {
                let folders = trigger.mode == Mode::ReceiveDirectory;
                let picked = match plan {
                    Plan::Upload(paths) => Ok(Some(paths)),
                    _ => self.while_waiting(end.upload_paths(folders)).await,
                };
                match picked {
                    Ok(picked) => {
                        let picked = picked.unwrap_or_default();
                        self.upload(fs.as_ref(), picked, folders).await
                    }
                    Err(failure) => Err(failure),
                }
            }
        };
        if let Some(staged) = staged.take() {
            staged.discard(fs.as_ref()).await;
        }
        if outcome.is_err() && self.line_open {
            // The program's message goes below the last progress.
            let _ = self.actions.send(Action::Screen(b"\r\n".to_vec()));
        }
        let last = match outcome {
            Ok(last) => last,
            Err(Failure::Closed) => return,
            Err(Failure::Remote) => match self.drop_until_quiet(QUIET_AFTER_FAILURE).await {
                Ok(()) => None,
                Err(_) => return,
            },
            Err(Failure::Local(failure)) => {
                if self.drop_until_quiet(QUIET_AFTER_FAILURE).await.is_err() {
                    return;
                }
                let message = end.text(&TransferText::Failed(failure));
                Some(line("fail", &encode(message.as_bytes())))
            }
            Err(failure @ (Failure::Stopped | Failure::Interrupted)) => {
                let quiet = QUIET_AFTER_STOP.max(self.slowest_chunk * 2);
                if self.drop_until_quiet(quiet).await.is_err() {
                    return;
                }
                let message = match failure {
                    Failure::Stopped => end.text(&TransferText::Stopped),
                    _ => end.text(&TransferText::Interrupted),
                };
                Some(line("fail", &encode(message.as_bytes())))
            }
        };
        let _ = self.actions.send(Action::Finish {
            screen: Vec::new(),
            input: last,
            output: Vec::new(),
        });
    }

    /// Receives the files `tsz` sends; the `EXIT` line to end with, or the
    /// `ACT` declining them.
    async fn download(
        &mut self,
        end: &dyn LocalEnd,
        fs: &dyn LocalFs,
        staged: &mut Option<Staged>,
    ) -> Outcome<Option<Vec<u8>>> {
        match self.while_waiting(end.accept_download()).await? {
            DownloadAnswer::Accept => {}
            DownloadAnswer::Decline => return Ok(Some(action_line(false, false))),
            DownloadAnswer::Refuse => {
                let message = end.text(&TransferText::DownloadsDeclined);
                return Ok(Some(line("fail", &encode(message.as_bytes()))));
            }
        }
        let chosen = end.download_directory();
        let Some(folder) = self.while_waiting(chosen).await? else {
            return Ok(Some(action_line(false, false)));
        };
        let folder = check_folder(fs, folder).await?;
        self.send(action_line(true, false))?;
        let config = self.recv_config().await?;
        if config.directory {
            return Err(Failure::Local(TransferFailure::Unsupported));
        }

        let count = self.recv_number("NUM").await?;
        self.send(line("SUCC", &count.to_string()))?;
        let mut saved = Vec::new();
        for _ in 0..count {
            let name =
                String::from_utf8_lossy(&self.recv_decoded("NAME", false).await?).into_owned();
            let name = clean_name(&name);
            let (staging, writer) = stage(fs, &folder, &name).await?;
            *staged = Some(Staged {
                path: staging,
                writer,
            });
            let shown = free_name(fs, &folder, &name).await?;
            self.send(line("SUCC", &encode(shown.as_bytes())))?;

            let size = self.recv_number("SIZE").await?;
            self.send(line("SUCC", &size.to_string()))?;
            let mut progress = Progress::new(&shown, size);
            let mut digest = md5::Context::new();
            let mut received = 0;
            while received < size {
                let started = Instant::now();
                let limit = usize::try_from(size - received)
                    .unwrap_or(usize::MAX)
                    .min(MAX_CHUNK);
                let data = self.recv_data(limit).await?;
                let writer = &mut staged.as_mut().expect("a file is staged").writer;
                writer.write_all(&data).await?;
                digest.consume(&data);
                received += data.len() as u64;
                self.send(line("SUCC", &data.len().to_string()))?;
                self.slowest_chunk = self.slowest_chunk.max(started.elapsed());
                self.show_progress(&mut progress, received, false);
            }
            let expected = self.recv_decoded("MD5", false).await?;
            let digest = digest.finalize().0;
            if expected != digest {
                return Err(Failure::Local(TransferFailure::Checksum));
            }
            let staging = staged.take().expect("a file is staged");
            let name = staging.publish(fs, &folder, &name).await?;
            self.show_progress(&mut progress, size, true);
            self.send(line("SUCC", &encode(&digest)))?;
            saved.push(name);
        }
        let header = self.end.text(&TransferText::Saved {
            count: saved.len(),
            folder: folder.display().to_string(),
        });
        let message = with_names(header, &saved);
        Ok(Some(line("EXIT", &encode(message.as_bytes()))))
    }

    /// Reads the program's `CFG` and takes its timeout and display options;
    /// fails for what this client cannot do.
    async fn recv_config(&mut self) -> Outcome<Config> {
        let config: Config = serde_json::from_slice(&self.recv_decoded("CFG", true).await?)
            .map_err(|_| Failure::Local(TransferFailure::Protocol))?;
        self.timeout = match config.timeout {
            Some(0) => None,
            Some(seconds) => Some(Duration::from_secs(seconds)),
            None => Some(DEFAULT_TIMEOUT),
        };
        self.junk = config.tmux_output_junk;
        self.quiet = config.quiet;
        if config.binary || config.protocol.unwrap_or(0) > PROTOCOL {
            return Err(Failure::Local(TransferFailure::Unsupported));
        }
        Ok(config)
    }

    /// Sends the picked files (`folders`: files and folders) to `trz`; the
    /// `EXIT` line to end with, or the `ACT` declining when none are picked.
    async fn upload(
        &mut self,
        fs: &dyn LocalFs,
        picked: Vec<PathBuf>,
        folders: bool,
    ) -> Outcome<Option<Vec<u8>>> {
        if picked.is_empty() {
            return Ok(Some(action_line(false, true)));
        }
        let sources = sources(fs, &picked, folders).await?;
        self.send(action_line(true, true))?;
        let config = self.recv_config().await?;
        if config.directory != folders {
            return Err(Failure::Local(TransferFailure::Protocol));
        }
        let max_chunk = config
            .bufsize
            .and_then(|size| usize::try_from(size).ok())
            .unwrap_or(MAX_UPLOAD_CHUNK)
            .clamp(1024, MAX_UPLOAD_CHUNK);

        self.send(line("NUM", &sources.len().to_string()))?;
        self.expect_number(sources.len() as u64).await?;
        let mut sent: Vec<String> = Vec::new();
        let mut chunk = FIRST_UPLOAD_CHUNK.min(max_chunk);
        for source in &sources {
            let name = if folders {
                serde_json::json!({
                    "path_id": source.path_id,
                    "path_name": source.names,
                    "is_dir": source.is_dir,
                    "archive": false,
                    "size": source.size,
                })
                .to_string()
            } else {
                source.names.last().cloned().unwrap_or_default()
            };
            self.send(line("NAME", &encode(name.as_bytes())))?;
            let remote =
                String::from_utf8_lossy(&self.recv_decoded("SUCC", false).await?).into_owned();
            if !sent.contains(&remote) {
                sent.push(remote);
            }
            if source.is_dir {
                continue;
            }
            let shown = source.names.last().cloned().unwrap_or_default();
            let mut reader = fs.open_read(&source.path).await?;
            self.send(line("SIZE", &source.size.to_string()))?;
            self.expect_number(source.size).await?;
            let mut progress = Progress::new(&shown, source.size);
            let mut digest = md5::Context::new();
            let mut done = 0;
            let mut buffer = vec![0; chunk];
            while done < source.size {
                let started = Instant::now();
                let want = usize::try_from(source.size - done)
                    .unwrap_or(usize::MAX)
                    .min(chunk);
                let data = read_full(&mut reader, &mut buffer[..want]).await?;
                if data.len() < want {
                    return Err(Failure::Local(TransferFailure::Changed {
                        path: source.path.display().to_string(),
                    }));
                }
                digest.consume(data);
                self.send(line("DATA", &encode(data)))?;
                self.expect_number(data.len() as u64).await?;
                done += data.len() as u64;
                let took = started.elapsed();
                self.slowest_chunk = self.slowest_chunk.max(took);
                self.show_progress(&mut progress, done, false);
                if want == chunk && took < FAST_CHUNK && chunk < max_chunk {
                    chunk = (chunk * 2).min(max_chunk);
                    buffer.resize(chunk, 0);
                }
            }
            let digest = digest.finalize().0;
            self.send(line("MD5", &encode(&digest)))?;
            if self.recv_decoded("SUCC", false).await? != digest {
                return Err(Failure::Local(TransferFailure::Checksum));
            }
            self.show_progress(&mut progress, source.size, true);
        }
        let header = self.end.text(&TransferText::Sent { count: sent.len() });
        let message = with_names(header, &sent);
        Ok(Some(line("EXIT", &encode(message.as_bytes()))))
    }

    /// Waits for `SUCC` with `expected`, the number just sent.
    async fn expect_number(&mut self, expected: u64) -> Outcome<()> {
        if self.recv_number("SUCC").await? == expected {
            Ok(())
        } else {
            Err(Failure::Local(TransferFailure::Protocol))
        }
    }

    /// Waits for `future`, dropping output meanwhile (the program sends
    /// nothing before it has an answer, so it is not protocol; should the
    /// transfer end without answering, the filter shows it).
    async fn while_waiting<T>(
        &mut self,
        future: impl std::future::Future<Output = T>,
    ) -> Outcome<T> {
        super::while_waiting(&mut self.inputs, &self.backlog, &mut self.connected, future).await
    }

    /// Drops output until none arrives for `quiet` while connected.
    async fn drop_until_quiet(&mut self, quiet: Duration) -> Outcome<()> {
        self.received.clear();
        self.scanned = 0;
        let mut until = Instant::now() + quiet;
        loop {
            tokio::select! {
                () = tokio::time::sleep_until(until), if self.connected => return Ok(()),
                input = self.inputs.recv() => match input {
                    None => return Err(Failure::Closed),
                    Some(Input::Output(bytes)) => {
                        self.backlog.take(bytes.len());
                        until = Instant::now() + quiet;
                    }
                    Some(Input::Lost) => self.connected = false,
                    Some(Input::Resumed) => {
                        self.connected = true;
                        until = Instant::now() + quiet;
                    }
                    Some(Input::Stop) => {}
                },
            }
        }
    }

    /// The next line, without its newline (and a carriage return before it).
    async fn recv_line(&mut self) -> Outcome<Vec<u8>> {
        let deadline = self.timeout.map(|timeout| Instant::now() + timeout);
        loop {
            if let Some(at) = self.received[self.scanned..]
                .iter()
                .position(|&b| b == b'\n')
            {
                let end = self.scanned + at;
                let mut line: Vec<u8> = self.received.drain(..=end).collect();
                self.scanned = 0;
                line.pop();
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                return Ok(line);
            }
            self.scanned = self.received.len();
            if self.received.len() > MAX_LINE {
                return Err(Failure::Local(TransferFailure::Protocol));
            }
            tokio::select! {
                () = sleep_until(deadline) => {
                    return Err(Failure::Local(TransferFailure::Timeout));
                }
                input = self.inputs.recv() => match input {
                    None => return Err(Failure::Closed),
                    Some(Input::Output(bytes)) => {
                        self.backlog.take(bytes.len());
                        self.received.extend_from_slice(&bytes);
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

    /// The payload of the next line, which must be of type `expect`.
    async fn recv_payload(&mut self, expect: &str, may_have_junk: bool) -> Outcome<Vec<u8>> {
        let mut line = self.recv_line().await?;
        // The terminal's echo of the line just sent, before the program
        // turned echo off; the program never sends that line itself.
        while !self.last_sent.is_empty() && line == self.last_sent {
            line = self.recv_line().await?;
        }
        if may_have_junk || self.junk {
            let start = find_last(&line, format!("#{expect}:").as_bytes())
                .or_else(|| line.iter().rposition(|&b| b == b'#'));
            if let Some(start) = start {
                line.drain(..start);
            }
        }
        let colon = line.iter().position(|&b| b == b':');
        let (kind, payload) = match colon {
            Some(colon) if line.first() == Some(&b'#') => {
                (&line[1..colon], line[colon + 1..].to_vec())
            }
            _ => return Err(Failure::Local(TransferFailure::Protocol)),
        };
        if kind == expect.as_bytes() {
            return Ok(payload);
        }
        if matches!(kind, b"FAIL" | b"fail" | b"EXIT") {
            return Err(Failure::Remote);
        }
        log::warn!(
            "In-terminal transfer expected {expect}, got {}",
            String::from_utf8_lossy(kind)
        );
        Err(Failure::Local(TransferFailure::Protocol))
    }

    async fn recv_decoded(&mut self, expect: &str, may_have_junk: bool) -> Outcome<Vec<u8>> {
        let payload = self.recv_payload(expect, may_have_junk).await?;
        decode(&payload, MAX_LINE)
    }

    async fn recv_number(&mut self, expect: &str) -> Outcome<u64> {
        let payload = self.recv_payload(expect, false).await?;
        std::str::from_utf8(&payload)
            .ok()
            .and_then(|text| text.parse().ok())
            .ok_or(Failure::Local(TransferFailure::Protocol))
    }

    async fn recv_data(&mut self, limit: usize) -> Outcome<Vec<u8>> {
        let payload = self.recv_payload("DATA", false).await?;
        let data = decode(&payload, limit)?;
        if data.is_empty() {
            return Err(Failure::Local(TransferFailure::Protocol));
        }
        Ok(data)
    }

    fn send(&mut self, bytes: Vec<u8>) -> Outcome<()> {
        self.last_sent = bytes.strip_suffix(b"\n").unwrap_or(&bytes).to_vec();
        self.actions
            .send(Action::Shell(bytes))
            .map_err(|_| Failure::Closed)
    }

    fn show_progress(&mut self, progress: &mut Progress, received: u64, done: bool) {
        if self.quiet {
            return;
        }
        let cols = usize::from(self.cols.load(Ordering::Relaxed));
        if let Some(text) = progress.line(received, done, cols, self.end.as_ref()) {
            self.line_open = !done;
            let _ = self.actions.send(Action::Screen(text.into_bytes()));
        }
    }
}

async fn sleep_until(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

/// The `ACT` line: whether this client takes the transfer, and what it
/// supports (`folders`: sending folders, for uploads only).
fn action_line(confirm: bool, folders: bool) -> Vec<u8> {
    let action = serde_json::json!({
        "lang": "rs",
        "version": "1.2.0",
        "confirm": confirm,
        "newline": "\n",
        "protocol": PROTOCOL,
        "binary": false,
        "support_dir": folders,
    });
    line("ACT", &encode(action.to_string().as_bytes()))
}

fn line(kind: &str, payload: &str) -> Vec<u8> {
    format!("#{kind}:{payload}\n").into_bytes()
}

fn encode(bytes: &[u8]) -> String {
    let mut zlib = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    zlib.write_all(bytes).expect("writing to memory succeeds");
    let compressed = zlib.finish().expect("writing to memory succeeds");
    base64::engine::general_purpose::STANDARD.encode(compressed)
}

/// Decodes a payload of at most `limit` bytes.
fn decode(payload: &[u8], limit: usize) -> Outcome<Vec<u8>> {
    let compressed = base64::engine::general_purpose::STANDARD
        .decode(payload)
        .map_err(|_| Failure::Local(TransferFailure::Protocol))?;
    let mut data = Vec::new();
    flate2::read::ZlibDecoder::new(compressed.as_slice())
        .take(limit as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|_| Failure::Local(TransferFailure::Protocol))?;
    if data.len() > limit {
        return Err(Failure::Local(TransferFailure::Protocol));
    }
    Ok(data)
}

fn find_last(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .rposition(|window| window == needle)
}

/// The chosen folder, checked to be an absolute path to a directory.
pub(super) async fn check_folder(fs: &dyn LocalFs, folder: PathBuf) -> Outcome<PathBuf> {
    let path = folder.display().to_string();
    if !folder.is_absolute() {
        return Err(Failure::Local(TransferFailure::NotAbsolute { path }));
    }
    let stat = fs.stat(&folder).await?;
    if stat.kind != FileKind::Dir {
        return Err(Failure::Local(TransferFailure::NotAFolder { path }));
    }
    Ok(folder)
}

/// A file name from the Host made safe to create in one folder: one path
/// component, no control characters, nothing a supported system refuses.
pub(super) fn clean_name(name: &str) -> String {
    let mut clean: String = name
        .chars()
        .map(|ch| {
            if ch.is_control() || matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
            {
                '_'
            } else {
                ch
            }
        })
        .collect();
    // Windows drops trailing dots and spaces.
    while clean.ends_with(['.', ' ']) {
        clean.pop();
        if clean.is_empty() {
            break;
        }
    }
    if clean.is_empty() {
        return "download".into();
    }
    let stem = clean
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.as_bytes()[3].is_ascii_digit());
    if reserved {
        clean.insert(0, '_');
    }
    // Most file systems take names of up to 255 bytes.
    let mut end = clean.len().min(200);
    while !clean.is_char_boundary(end) {
        end -= 1;
    }
    clean.truncate(end);
    // Re-strip trailing dots/spaces that truncation may have exposed (e.g. "a"*199 + ".txt" -> "a"*199 + ".").
    while clean.ends_with(['.', ' ']) {
        clean.pop();
    }
    if clean.is_empty() {
        return "download".into();
    }
    clean
}

/// `name`, or `name (1)`, `name (2)`, ... before the extension: the first
/// that is not taken in `folder`.
pub(super) async fn free_name(fs: &dyn LocalFs, folder: &Path, name: &str) -> Outcome<String> {
    for n in 0..1000 {
        let candidate = crate::files::numbered_name(name, n);
        match fs.lstat(&folder.join(&candidate)).await {
            Err(FsError::NotFound(_)) => return Ok(candidate),
            Ok(_) => {}
            Err(error) => return Err(error.into()),
        }
    }
    Err(Failure::Local(TransferFailure::NoFreeName {
        name: name.into(),
    }))
}

pub(super) async fn stage(
    fs: &dyn LocalFs,
    folder: &Path,
    name: &str,
) -> Outcome<(PathBuf, FileWriter)> {
    let path = folder.join(format!(".{name}.{}.part", uuid::Uuid::new_v4().simple()));
    let writer = fs.create_new(&path, false).await?;
    Ok((path, writer))
}

impl Staged {
    /// Moves the finished file to the first free name for `name`, never
    /// replacing a file; returns the name it got.
    pub(super) async fn publish(
        mut self,
        fs: &dyn LocalFs,
        folder: &Path,
        name: &str,
    ) -> Outcome<String> {
        if let Err(error) = self.writer.shutdown().await {
            self.discard(fs).await;
            return Err(error.into());
        }
        for _ in 0..1000 {
            let target = free_name(fs, folder, name).await;
            let target = match target {
                Ok(target) => target,
                Err(failure) => {
                    let _ = fs.remove_file(&self.path).await;
                    return Err(failure);
                }
            };
            match fs
                .publish_transfer(&self.path, &folder.join(&target), false)
                .await
            {
                Ok(()) => return Ok(target),
                // Taken since it was checked: try the next name.
                Err(FsError::AlreadyExists(_)) => {}
                Err(error) => {
                    let _ = fs.remove_file(&self.path).await;
                    return Err(error.into());
                }
            }
        }
        let _ = fs.remove_file(&self.path).await;
        Err(Failure::Local(TransferFailure::NoFreeName {
            name: name.into(),
        }))
    }

    pub(super) async fn discard(mut self, fs: &dyn LocalFs) {
        let _ = self.writer.shutdown().await;
        drop(self.writer);
        if let Err(error) = fs.remove_file(&self.path).await {
            log::warn!("could not remove an unfinished download: {error}");
        }
    }
}

/// `header`, then each name on a line of its own.
pub(super) fn with_names(mut message: String, names: &[String]) -> String {
    for name in names {
        message.push_str("\r\n- ");
        message.push_str(name);
    }
    message
}

/// Reads until `buffer` is full or the file ends; what was read.
pub(super) async fn read_full<'a>(
    reader: &mut FileReader,
    buffer: &'a mut [u8],
) -> Outcome<&'a [u8]> {
    use tokio::io::AsyncReadExt;
    let mut filled = 0;
    while filled < buffer.len() {
        let read = reader.read(&mut buffer[filled..]).await?;
        if read == 0 {
            break;
        }
        filled += read;
    }
    Ok(&buffer[..filled])
}

/// One file or folder an upload sends.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Source {
    /// The picked path it belongs to, by index.
    path_id: usize,
    /// Its path from that picked path's folder: the picked name first.
    pub(super) names: Vec<String>,
    is_dir: bool,
    pub(super) size: u64,
    pub(super) path: PathBuf,
}

/// What uploading `picked` sends: each file, or (`folders`) each folder
/// before its contents, sorted by name. Symlinks to files are sent as
/// files; symlinks to folders are not followed, nor are sockets, devices
/// and FIFOs inside a folder. Only `picked` and what is inside them is read.
pub(super) async fn sources(
    fs: &dyn LocalFs,
    picked: &[PathBuf],
    folders: bool,
) -> Outcome<Vec<Source>> {
    let mut sources = Vec::new();
    for (path_id, path) in picked.iter().enumerate() {
        let shown = path.display().to_string();
        if !path.is_absolute() {
            return Err(Failure::Local(TransferFailure::NotAbsolute { path: shown }));
        }
        let name = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .ok_or(Failure::Local(TransferFailure::NotAFile {
                path: shown.clone(),
            }))?;
        let stat = fs.stat(path).await?;
        match stat.kind {
            FileKind::File => sources.push(Source {
                path_id,
                names: vec![name],
                is_dir: false,
                size: stat.size,
                path: path.clone(),
            }),
            FileKind::Dir if folders => {
                let mut pending = vec![(path.clone(), vec![name])];
                while let Some((dir, names)) = pending.pop() {
                    sources.push(Source {
                        path_id,
                        names: names.clone(),
                        is_dir: true,
                        size: 0,
                        path: dir.clone(),
                    });
                    let mut entries = fs.list_dir(&dir).await?;
                    entries.sort_by(|a, b| a.name.cmp(&b.name));
                    let mut subfolders = Vec::new();
                    for entry in entries {
                        let child = dir.join(&entry.name);
                        let mut child_names = names.clone();
                        child_names.push(entry.name.clone());
                        match (entry.kind, entry.link_target) {
                            (FileKind::Dir, _) => subfolders.push((child, child_names)),
                            (FileKind::File, _) => sources.push(Source {
                                path_id,
                                names: child_names,
                                is_dir: false,
                                size: entry.size,
                                path: child,
                            }),
                            (FileKind::Symlink, Some(FileKind::File)) => {
                                let size = fs.stat(&child).await?.size;
                                sources.push(Source {
                                    path_id,
                                    names: child_names,
                                    is_dir: false,
                                    size,
                                    path: child,
                                });
                            }
                            _ => {}
                        }
                    }
                    // Popped in name order.
                    pending.extend(subfolders.into_iter().rev());
                }
            }
            _ => return Err(Failure::Local(TransferFailure::NotAFile { path: shown })),
        }
    }
    Ok(sources)
}

/// One file's progress line.
pub(super) struct Progress {
    name: String,
    size: u64,
    started: Instant,
    shown: Option<Instant>,
}

impl Progress {
    pub(super) fn new(name: &str, size: u64) -> Self {
        Self {
            name: name.to_owned(),
            size,
            started: Instant::now(),
            shown: None,
        }
    }

    /// The line to draw now, if it is time to draw one.
    pub(super) fn line(
        &mut self,
        received: u64,
        done: bool,
        cols: usize,
        end: &dyn LocalEnd,
    ) -> Option<String> {
        let now = Instant::now();
        if !done && self.shown.is_some_and(|at| now - at < PROGRESS_INTERVAL) {
            return None;
        }
        self.shown = Some(now);
        let percent = received
            .saturating_mul(100)
            .checked_div(self.size)
            .unwrap_or(100);
        let seconds = (now - self.started).as_secs_f64().max(0.001);
        let speed = (received as f64 / seconds) as u64;
        let mut text = end.text(&TransferText::Progress {
            name: self.name.clone(),
            percent,
            done: human(received),
            total: human(self.size),
            speed: human(speed),
        });
        let width = cols.saturating_sub(1).max(1);
        if let Some((cut, _)) = text.char_indices().nth(width) {
            text.truncate(cut);
        }
        let end = if done { "\r\n" } else { "" };
        Some(format!("\r\x1b[K{text}{end}"))
    }
}

fn human(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KiB", "MiB", "GiB", "TiB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} B")
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payloads_survive_encoding() {
        let data: Vec<u8> = (0..=255).collect();
        let encoded = encode(&data);
        assert!(encoded.bytes().all(|b| b.is_ascii_graphic()));
        assert_eq!(decode(encoded.as_bytes(), 256).unwrap(), data);
        assert!(decode(encoded.as_bytes(), 255).is_err());
    }

    #[test]
    fn names_from_the_host_stay_in_the_folder() {
        assert_eq!(clean_name("report.pdf"), "report.pdf");
        assert_eq!(
            clean_name("../../.ssh/authorized_keys"),
            ".._.._.ssh_authorized_keys"
        );
        assert_eq!(clean_name(".."), "download");
        assert_eq!(clean_name("a\x1b[31mb\r\n"), "a_[31mb__");
        assert_eq!(clean_name("C:\\Windows\\x"), "C__Windows_x");
        assert_eq!(clean_name("nul.txt"), "_nul.txt");
        assert_eq!(clean_name("name. "), "name");
        assert_eq!(clean_name(&"é".repeat(150)).len(), 200);
    }

    #[tokio::test]
    async fn the_terminals_echo_of_the_line_sent_is_not_taken_for_a_reply() {
        let (inputs, received) = mpsc::unbounded_channel();
        let (actions, _sent) = mpsc::unbounded_channel();
        let backlog = Arc::new(Backlog::default());
        let mut session = Session::new(
            received,
            actions,
            backlog.clone(),
            Arc::default(),
            Arc::new(English),
        );
        let act = action_line(true, true);
        session.send(act.clone()).unwrap();
        let mut output = act.strip_suffix(b"\n").unwrap().to_vec();
        output.extend_from_slice(b"\r\n#CFG:e30=\n");
        backlog.add(output.len());
        inputs.send(Input::Output(output)).unwrap();
        assert_eq!(session.recv_payload("CFG", true).await.unwrap(), b"e30=");
    }

    struct English;

    impl LocalEnd for English {
        fn fs(&self) -> Arc<dyn LocalFs> {
            Arc::new(crate::files::DiskFs)
        }

        fn download_directory(&self) -> crate::ssh::BoxFuture<'static, Option<PathBuf>> {
            Box::pin(async { None })
        }
    }

    #[test]
    fn progress_fits_the_terminal_width() {
        let mut progress = Progress::new("a-very-long-file-name.bin", 4096);
        let line = progress.line(1024, false, 20, &English).unwrap();
        assert_eq!(line, "\r\x1b[Ka-very-long-file-na");
        assert_eq!(progress.line(2048, false, 20, &English), None, "throttled");
        let done = progress.line(4096, true, 200, &English).unwrap();
        assert!(done.contains("100%  4.0 KiB / 4.0 KiB"), "{done}");
        assert!(done.ends_with("\r\n"));
    }

    #[test]
    fn a4_5_clean_name_strips_trailing_dots_and_spaces_exposed_by_truncation() {
        let name = format!("{}.txt", "a".repeat(199));
        let cleaned = clean_name(&name);
        assert!(cleaned.len() <= 200);
        assert!(
            !cleaned.ends_with('.') && !cleaned.ends_with(' '),
            "truncation left trailing dot/space: {cleaned:?}"
        );
        let spaces = format!("{}   x", "b".repeat(197));
        let cleaned2 = clean_name(&spaces);
        assert!(!cleaned2.ends_with(' ') && !cleaned2.ends_with('.'));
    }
}
