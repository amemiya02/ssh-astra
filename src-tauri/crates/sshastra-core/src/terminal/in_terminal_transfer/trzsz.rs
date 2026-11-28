//! The transfer protocol of `trz` / `tsz`, this app being the client.
//!
//! Messages are lines `#TYPE:payload\n`. Strings and binary payloads are
//! zlib-compressed and then base64-encoded; numbers are decimal. After the
//! trigger the client sends `ACT` (accept or decline, and what it supports)
//! and the program answers with `CFG`. A download (`tsz`) then sends `NUM`
//! files, each as `NAME`, `SIZE`, `DATA` chunks and `MD5`; the client
//! confirms every message with `SUCC` and ends with `EXIT`, a message the
//! program prints. `FAIL` / `fail` from either side ends a transfer with a
//! message. This client speaks protocol 1 (one confirmation per chunk) in
//! base64 mode, so protocol bytes are printable ASCII.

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
use super::{Action, Backlog, Input, LocalEnd};
use crate::files::{FileKind, FileWriter, FsError, LocalFs};

const PROTOCOL: u32 = 1;
/// The longest line taken: a full chunk, compressed and encoded, plus room.
const MAX_LINE: usize = MAX_CHUNK / 3 * 4 + 64 * 1024;
/// The most data one `DATA` line may carry.
const MAX_CHUNK: usize = 32 * 1024 * 1024;
/// How long to wait for the program before the transfer's own timeout is known.
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(20);
/// After a failure, output is dropped until it pauses this long.
const QUIET_AFTER_FAILURE: Duration = Duration::from_millis(100);
/// After a stop, output is dropped until it pauses this long (at least).
const QUIET_AFTER_STOP: Duration = Duration::from_millis(500);
const PROGRESS_INTERVAL: Duration = Duration::from_millis(200);

/// Why a transfer did not end with `EXIT`.
#[derive(Debug)]
enum Failure {
    /// Something failed here; the program is told why.
    Local(String),
    /// The user stopped it.
    Stopped,
    /// A Durable Terminal's Connection dropped during it.
    Interrupted,
    /// The program failed or ended it; it prints its own message.
    Remote,
    /// The Terminal went away.
    Closed,
}

type Outcome<T> = Result<T, Failure>;

impl From<FsError> for Failure {
    fn from(error: FsError) -> Self {
        Failure::Local(error.to_string())
    }
}

impl From<std::io::Error> for Failure {
    fn from(error: std::io::Error) -> Self {
        Failure::Local(error.to_string())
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
}

/// One running transfer, on a task of its own.
pub(super) struct Session {
    inputs: mpsc::UnboundedReceiver<Input>,
    actions: mpsc::UnboundedSender<Action>,
    backlog: Arc<Backlog>,
    cols: Arc<AtomicU16>,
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
}

/// A file being received, staged beside its destination.
struct Staged {
    path: PathBuf,
    writer: FileWriter,
}

impl Session {
    pub(super) fn new(
        inputs: mpsc::UnboundedReceiver<Input>,
        actions: mpsc::UnboundedSender<Action>,
        backlog: Arc<Backlog>,
        cols: Arc<AtomicU16>,
    ) -> Self {
        Self {
            inputs,
            actions,
            backlog,
            cols,
            received: Vec::new(),
            scanned: 0,
            connected: true,
            timeout: Some(DEFAULT_TIMEOUT),
            junk: false,
            quiet: false,
            line_open: false,
            slowest_chunk: Duration::ZERO,
        }
    }

    pub(super) async fn run(mut self, trigger: Trigger, end: Arc<dyn LocalEnd>) {
        log::info!(
            "In-terminal transfer started mode={:?} programVersion={}",
            trigger.mode,
            trigger.version
        );
        let fs = end.fs();
        let mut staged = None;
        let outcome = match trigger.mode {
            Mode::Send => self.download(end.as_ref(), fs.as_ref(), &mut staged).await,
            // Uploads are not offered yet: the program prints "Cancelled".
            Mode::Receive | Mode::ReceiveDirectory | Mode::ReceiveNamed => {
                Ok(Some(action_line(false)))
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
            Err(Failure::Local(message)) => {
                if self.drop_until_quiet(QUIET_AFTER_FAILURE).await.is_err() {
                    return;
                }
                Some(line("FAIL", &encode(message.as_bytes())))
            }
            Err(failure @ (Failure::Stopped | Failure::Interrupted)) => {
                let quiet = QUIET_AFTER_STOP.max(self.slowest_chunk * 2);
                if self.drop_until_quiet(quiet).await.is_err() {
                    return;
                }
                let message = match failure {
                    Failure::Stopped => "Stopped",
                    _ => "Interrupted",
                };
                Some(line("fail", &encode(message.as_bytes())))
            }
        };
        let _ = self.actions.send(Action::Finish(last));
    }

    /// Receives the files `tsz` sends; the `EXIT` line to end with, or the
    /// `ACT` declining them.
    async fn download(
        &mut self,
        end: &dyn LocalEnd,
        fs: &dyn LocalFs,
        staged: &mut Option<Staged>,
    ) -> Outcome<Option<Vec<u8>>> {
        let chosen = end.download_directory();
        let Some(folder) = self.while_waiting(chosen).await? else {
            return Ok(Some(action_line(false)));
        };
        let folder = check_folder(fs, folder).await?;
        self.send(action_line(true))?;
        let config: Config = serde_json::from_slice(&self.recv_decoded("CFG", true).await?)
            .map_err(|e| Failure::Local(format!("invalid configuration: {e}")))?;
        self.timeout = match config.timeout {
            Some(0) => None,
            Some(seconds) => Some(Duration::from_secs(seconds)),
            None => Some(DEFAULT_TIMEOUT),
        };
        self.junk = config.tmux_output_junk;
        self.quiet = config.quiet;
        if config.binary || config.directory || config.protocol.unwrap_or(0) > PROTOCOL {
            return Err(Failure::Local(
                "the transfer asks for a mode this client does not support".into(),
            ));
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
                return Err(Failure::Local("Check MD5 failed".into()));
            }
            let staging = staged.take().expect("a file is staged");
            let name = staging.publish(fs, &folder, &name).await?;
            self.show_progress(&mut progress, size, true);
            self.send(line("SUCC", &encode(&digest)))?;
            saved.push(name);
        }
        let message = saved_message(&saved, &folder);
        Ok(Some(line("EXIT", &encode(message.as_bytes()))))
    }

    /// Waits for `future`, dropping output meanwhile (the program sends
    /// nothing before it has an answer).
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
                return Err(Failure::Local("a message is too long".into()));
            }
            tokio::select! {
                () = sleep_until(deadline) => {
                    return Err(Failure::Local("Receive data timeout".into()));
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
            _ => return Err(Failure::Local("an unexpected message".into())),
        };
        if kind == expect.as_bytes() {
            return Ok(payload);
        }
        if matches!(kind, b"FAIL" | b"fail" | b"EXIT") {
            return Err(Failure::Remote);
        }
        Err(Failure::Local(format!(
            "expected {expect}, got {}",
            String::from_utf8_lossy(kind)
        )))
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
            .ok_or_else(|| Failure::Local(format!("an invalid {expect}")))
    }

    async fn recv_data(&mut self, limit: usize) -> Outcome<Vec<u8>> {
        let payload = self.recv_payload("DATA", false).await?;
        let data = decode(&payload, limit)?;
        if data.is_empty() {
            return Err(Failure::Local("an empty chunk".into()));
        }
        Ok(data)
    }

    fn send(&self, bytes: Vec<u8>) -> Outcome<()> {
        self.actions
            .send(Action::Shell(bytes))
            .map_err(|_| Failure::Closed)
    }

    fn show_progress(&mut self, progress: &mut Progress, received: u64, done: bool) {
        if self.quiet {
            return;
        }
        let cols = usize::from(self.cols.load(Ordering::Relaxed));
        if let Some(text) = progress.line(received, done, cols) {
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

/// The `ACT` line: whether this client takes the transfer, and what it supports.
fn action_line(confirm: bool) -> Vec<u8> {
    let action = serde_json::json!({
        "lang": "rs",
        "version": "1.2.0",
        "confirm": confirm,
        "newline": "\n",
        "protocol": PROTOCOL,
        "binary": false,
        "support_dir": false,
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
        .map_err(|_| Failure::Local("invalid base64".into()))?;
    let mut data = Vec::new();
    flate2::read::ZlibDecoder::new(compressed.as_slice())
        .take(limit as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|_| Failure::Local("invalid compressed data".into()))?;
    if data.len() > limit {
        return Err(Failure::Local("a chunk is larger than the file".into()));
    }
    Ok(data)
}

fn find_last(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .rposition(|window| window == needle)
}

/// The chosen folder, checked to be an absolute path to a directory.
async fn check_folder(fs: &dyn LocalFs, folder: PathBuf) -> Outcome<PathBuf> {
    if !folder.is_absolute() {
        return Err(Failure::Local(format!(
            "{} is not an absolute path",
            folder.display()
        )));
    }
    let stat = fs.stat(&folder).await?;
    if stat.kind != FileKind::Dir {
        return Err(Failure::Local(format!(
            "{} is not a folder",
            folder.display()
        )));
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
    clean
}

/// `name`, or `name (1)`, `name (2)`, ... before the extension: the first
/// that is not taken in `folder`.
async fn free_name(fs: &dyn LocalFs, folder: &Path, name: &str) -> Outcome<String> {
    for n in 0..1000 {
        let candidate = numbered(name, n);
        match fs.lstat(&folder.join(&candidate)).await {
            Err(FsError::NotFound(_)) => return Ok(candidate),
            Ok(_) => {}
            Err(error) => return Err(error.into()),
        }
    }
    Err(Failure::Local(format!("no free name for {name}")))
}

fn numbered(name: &str, n: u32) -> String {
    if n == 0 {
        return name.to_owned();
    }
    match name.rfind('.').filter(|&dot| dot > 0) {
        Some(dot) => format!("{} ({n}){}", &name[..dot], &name[dot..]),
        None => format!("{name} ({n})"),
    }
}

async fn stage(fs: &dyn LocalFs, folder: &Path, name: &str) -> Outcome<(PathBuf, FileWriter)> {
    let path = folder.join(format!(".{name}.{}.part", uuid::Uuid::new_v4().simple()));
    let writer = fs.create_new(&path, false).await?;
    Ok((path, writer))
}

impl Staged {
    /// Moves the finished file to the first free name for `name`, never
    /// replacing a file; returns the name it got.
    async fn publish(mut self, fs: &dyn LocalFs, folder: &Path, name: &str) -> Outcome<String> {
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
        Err(Failure::Local(format!("no free name for {name}")))
    }

    async fn discard(mut self, fs: &dyn LocalFs) {
        let _ = self.writer.shutdown().await;
        drop(self.writer);
        if let Err(error) = fs.remove_file(&self.path).await {
            log::warn!("could not remove an unfinished download: {error}");
        }
    }
}

fn saved_message(names: &[String], folder: &Path) -> String {
    let files = if names.len() == 1 { "file" } else { "files" };
    let mut message = format!("Saved {} {files} to {}", names.len(), folder.display());
    for name in names {
        message.push_str("\r\n- ");
        message.push_str(name);
    }
    message
}

/// One file's progress line.
struct Progress {
    name: String,
    size: u64,
    started: Instant,
    shown: Option<Instant>,
}

impl Progress {
    fn new(name: &str, size: u64) -> Self {
        Self {
            name: name.to_owned(),
            size,
            started: Instant::now(),
            shown: None,
        }
    }

    /// The line to draw now, if it is time to draw one.
    fn line(&mut self, received: u64, done: bool, cols: usize) -> Option<String> {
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
        let mut text = format!(
            "{}  {percent}%  {} / {}  {}/s",
            self.name,
            human(received),
            human(self.size),
            human(speed)
        );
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

    #[test]
    fn taken_names_get_a_number_before_the_extension() {
        assert_eq!(numbered("a.tar.gz", 0), "a.tar.gz");
        assert_eq!(numbered("a.tar.gz", 2), "a.tar (2).gz");
        assert_eq!(numbered(".bashrc", 1), ".bashrc (1)");
        assert_eq!(numbered("empty", 1), "empty (1)");
    }

    #[test]
    fn progress_fits_the_terminal_width() {
        let mut progress = Progress::new("a-very-long-file-name.bin", 4096);
        let line = progress.line(1024, false, 20).unwrap();
        assert_eq!(line, "\r\x1b[Ka-very-long-file-na");
        assert_eq!(progress.line(2048, false, 20), None, "throttled");
        let done = progress.line(4096, true, 200).unwrap();
        assert!(done.contains("100%  4.0 KiB / 4.0 KiB"), "{done}");
        assert!(done.ends_with("\r\n"));
    }
}
