use crate::util::MutexExt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, MutexGuard,
};

use chrono::{DateTime, FixedOffset, Utc};
use serde::Serialize;
use uuid::Uuid;

use super::log_name::{log_file_name, LogNameContext, DEFAULT_LOG_NAME_TEMPLATE};
use super::log_retention::{LogRetention, OpenLog, TerminalLogs};
use super::recording::RecordingWriter;
use super::tmux::{ControlEvent, TmuxEvent};
use super::{
    OutputBuffer, OutputFlow, Result, TerminalError, TerminalEvent, TerminalLogText, TerminalSize,
};

/// How a Terminal log is written: where, under which name, and whether each
/// line starts with its time.
#[derive(Debug, Clone)]
pub struct LogOptions {
    /// An absolute directory, made if missing.
    pub directory: PathBuf,
    /// The file name template ([`log_file_name`]); `.log` is added.
    pub name_template: String,
    /// Start every line with `[YYYY-MM-DD HH:MM:SS.mmm] `, the local time
    /// its first output arrived.
    pub timestamps: bool,
    /// The app's list of logs: the new log is added to it, and closing the
    /// log cleans up by `retention`. Without one the log is never removed.
    pub logs: Option<Arc<TerminalLogs>>,
    pub retention: LogRetention,
}

impl LogOptions {
    /// A log in `directory` with the default name and no timestamps.
    pub fn new(directory: impl Into<PathBuf>) -> Self {
        Self {
            directory: directory.into(),
            name_template: DEFAULT_LOG_NAME_TEMPLATE.into(),
            timestamps: false,
            logs: None,
            retention: LogRetention::default(),
        }
    }
}

impl From<&Path> for LogOptions {
    fn from(directory: &Path) -> Self {
        Self::new(directory)
    }
}

impl From<PathBuf> for LogOptions {
    fn from(directory: PathBuf) -> Self {
        Self::new(directory)
    }
}

/// The local wall clock a log names its file and stamps its lines by.
type LogClock = Arc<dyn Fn() -> DateTime<FixedOffset> + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputKind {
    Log,
    Recording,
}

/// State updates sent to the Terminal view in the order each file changes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum OutputStatus {
    Active,
    Stopped,
    Failed { message: String },
}

/// The output sideband for one Terminal across its lifetime, including reconnects.
pub struct TerminalOutput {
    host: String,
    address: Option<String>,
    clock: LogClock,
    notify: Box<dyn Fn(OutputKind, OutputStatus) + Send + Sync>,
    state: Mutex<OutputState>,
    // An idle Terminal does not lock, parse, copy or allocate per output chunk.
    capturing: AtomicBool,
    flow: OutputFlow,
    buffer: OutputBuffer,
}

struct OutputState {
    auto_log: Option<LogOptions>,
    log: Option<Box<LogWriter>>,
    recording: Option<Box<RecordingWriter>>,
    size: TerminalSize,
    ended: bool,
}

impl TerminalOutput {
    pub fn new(
        host: impl Into<String>,
        size: TerminalSize,
        auto_log: Option<LogOptions>,
        notify: impl Fn(OutputKind, OutputStatus) + Send + Sync + 'static,
    ) -> Self {
        let capturing = AtomicBool::new(auto_log.is_some());
        Self {
            host: host.into(),
            address: None,
            clock: Arc::new(|| chrono::Local::now().fixed_offset()),
            notify: Box::new(notify),
            state: Mutex::new(OutputState {
                auto_log,
                log: None,
                recording: None,
                size,
                ended: false,
            }),
            capturing,
            flow: OutputFlow::new(),
            buffer: OutputBuffer::new(),
        }
    }

    /// The Host's address, for log file name templates (`{address}`).
    pub fn with_address(mut self, address: impl Into<String>) -> Self {
        self.address = Some(address.into());
        self
    }

    /// Names and stamps logs by `clock` instead of the local system clock.
    pub fn with_clock(
        mut self,
        clock: impl Fn() -> DateTime<FixedOffset> + Send + Sync + 'static,
    ) -> Self {
        self.clock = Arc::new(clock);
        self
    }

    /// Keeps this Terminal's output in `buffer` instead of a buffer of its own.
    pub fn with_buffer(mut self, buffer: OutputBuffer) -> Self {
        self.buffer = buffer;
        self
    }

    /// The last of this Terminal's output, by offset. Every output byte passed
    /// on by [`wrap`](Self::wrap) is recorded before it reaches the sink.
    pub fn buffer(&self) -> OutputBuffer {
        self.buffer.clone()
    }

    /// The backpressure on this Terminal's output: every output byte passed on
    /// by [`wrap`](Self::wrap) counts until the screen acknowledges it.
    pub fn flow(&self) -> OutputFlow {
        self.flow.clone()
    }

    /// Taps ordered PTY output before passing the original events to the caller.
    pub fn wrap<F>(self: &Arc<Self>, mut sink: F) -> impl FnMut(TerminalEvent) + Send + 'static
    where
        F: FnMut(TerminalEvent) + Send + 'static,
    {
        let output = Arc::clone(self);
        move |event| {
            output.observe(&event);
            match &event {
                TerminalEvent::Output(bytes) => {
                    output.buffer.push(bytes);
                    output.flow.delivered(bytes.len());
                }
                // A tmux pane's output is no screen byte, but its view
                // acknowledges it like one.
                TerminalEvent::Tmux(
                    TmuxEvent::Control(ControlEvent::Output { data, .. })
                    | TmuxEvent::History { data, .. },
                ) => {
                    output.flow.delivered(data.len());
                }
                _ => {}
            }
            sink(event);
        }
    }

    pub(super) fn activate_auto(&self) {
        self.start_pending(&mut self.lock());
    }

    pub(super) fn start_log(&self, options: &LogOptions) -> Result<PathBuf> {
        let mut state = self.started()?;
        Ok(self.open_log(&mut state, options)?)
    }

    pub(super) fn start_recording(&self, directory: &Path) -> Result<PathBuf> {
        let mut state = self.started()?;
        if let Some(writer) = &state.recording {
            return Ok(writer.path.clone());
        }
        let writer = RecordingWriter::new(directory, &self.host, state.size)
            .map_err(TerminalError::Recording)?;
        let path = writer.path.clone();
        state.recording = Some(Box::new(writer));
        self.capturing.store(true, Ordering::Release);
        (self.notify)(OutputKind::Recording, OutputStatus::Active);
        Ok(path)
    }

    fn started(&self) -> Result<MutexGuard<'_, OutputState>> {
        let mut state = self.lock();
        if state.ended {
            return Err(TerminalError::Io("the Terminal has ended".into()));
        }
        self.start_pending(&mut state);
        Ok(state)
    }

    pub(super) fn stop(&self, kind: OutputKind) -> Result<()> {
        self.finish(&mut self.lock(), kind)
            .map_err(|error| match kind {
                OutputKind::Log => TerminalError::Log(error),
                OutputKind::Recording => TerminalError::Recording(error),
            })
    }

    /// Serialize the accepted resize with captured output. Output triggered by
    /// reflow can arrive as soon as the PTY receives the resize.
    pub(super) fn resize(
        &self,
        size: TerminalSize,
        apply: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        let mut state = self.lock();
        apply()?;
        if !state.ended && size != state.size {
            state.size = size;
            if let Some(writer) = &mut state.recording {
                if let Err(error) = writer.resize(size) {
                    state.recording.take();
                    self.refresh_capturing(&state);
                    self.report_failure(OutputKind::Recording, &error);
                }
            }
        }
        Ok(())
    }

    fn observe(&self, event: &TerminalEvent) {
        if !matches!(event, TerminalEvent::Exit { .. }) && !self.capturing.load(Ordering::Acquire) {
            return;
        }
        let mut state = self.lock();
        self.start_pending(&mut state);
        if matches!(event, TerminalEvent::Exit { .. }) {
            state.ended = true;
            for kind in [OutputKind::Log, OutputKind::Recording] {
                if let Err(error) = self.finish(&mut state, kind) {
                    self.report_failure(kind, &error);
                }
            }
            return;
        }
        if let Some(writer) = &mut state.recording {
            let result = match event {
                TerminalEvent::Output(bytes) => writer.write(bytes),
                TerminalEvent::Connection(_) => writer.finish_stream(),
                _ => return,
            };
            if let Err(error) = result {
                state.recording.take();
                self.refresh_capturing(&state);
                self.report_failure(OutputKind::Recording, &error);
            }
        }
        if let Some(writer) = &mut state.log {
            let result = match event {
                TerminalEvent::Output(bytes) => writer.write(bytes),
                TerminalEvent::Connection(_) => writer.finish_line(true),
                _ => return,
            };
            if let Err(error) = result {
                state.log.take();
                self.refresh_capturing(&state);
                self.report_failure(OutputKind::Log, &error);
            }
        }
    }

    fn start_pending(&self, state: &mut OutputState) {
        if let Some(options) = state.auto_log.take() {
            if let Err(error) = self.open_log(state, &options) {
                self.refresh_capturing(state);
                self.report_failure(OutputKind::Log, &error);
            }
        }
    }

    fn open_log(&self, state: &mut OutputState, options: &LogOptions) -> io::Result<PathBuf> {
        if let Some(writer) = &state.log {
            return Ok(writer.path.clone());
        }
        let writer = LogWriter::new(
            options,
            &self.host,
            self.address.as_deref(),
            Arc::clone(&self.clock),
        )?;
        let path = writer.path.clone();
        state.log = Some(Box::new(writer));
        self.capturing.store(true, Ordering::Release);
        (self.notify)(OutputKind::Log, OutputStatus::Active);
        Ok(path)
    }

    fn finish(&self, state: &mut OutputState, kind: OutputKind) -> io::Result<()> {
        let outcome = match kind {
            OutputKind::Log => state.log.take().map(|mut writer| writer.finish_line(false)),
            OutputKind::Recording => state
                .recording
                .take()
                .map(|mut writer| writer.finish_stream()),
        };
        self.refresh_capturing(state);
        if let Some(outcome) = outcome {
            (self.notify)(kind, OutputStatus::Stopped);
            outcome?;
        }
        Ok(())
    }

    fn refresh_capturing(&self, state: &OutputState) {
        let capturing = state.log.is_some() || state.recording.is_some();
        self.capturing.store(capturing, Ordering::Release);
    }

    fn report_failure(&self, kind: OutputKind, error: &io::Error) {
        (self.notify)(
            kind,
            OutputStatus::Failed {
                message: error.to_string(),
            },
        );
    }

    fn lock(&self) -> MutexGuard<'_, OutputState> {
        self.state.lock_or_recover()
    }
}

pub(super) const MAX_OUTPUT_CHUNK: usize = 64 * 1024;

pub(super) fn create_output_file(
    directory: &Path,
    host: &str,
    timestamp: DateTime<Utc>,
    extension: &str,
) -> io::Result<(PathBuf, File)> {
    check_output_directory(directory)?;
    let host: String = host
        .chars()
        .take(40)
        .map(|ch| {
            if ch.is_alphanumeric() || ch == '_' {
                ch
            } else {
                '-'
            }
        })
        .collect();
    let host = host.trim_matches('-');
    let host = if host.is_empty() { "Terminal" } else { host };
    let timestamp = timestamp.format("%Y%m%dT%H%M%SZ");
    let path = directory.join(format!(
        "{host}-{timestamp}-{}.{extension}",
        Uuid::new_v4().simple()
    ));
    let file = create_private_file(&path)?;
    Ok((path, file))
}

fn check_output_directory(directory: &Path) -> io::Result<()> {
    if !directory.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "the Terminal output directory must be an absolute path",
        ));
    }
    fs::create_dir_all(directory)
}

/// A new file only its owner can read; fails if `path` exists.
fn create_private_file(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

/// How many taken names a new log tries before giving up.
const MAX_LOG_NAME_TRIES: u32 = 1000;

/// Creates the log file named by `options`' template, counting `{seq}` up
/// while a name is taken.
fn create_log_file(
    options: &LogOptions,
    host: &str,
    address: Option<&str>,
    time: DateTime<FixedOffset>,
) -> io::Result<(PathBuf, File)> {
    check_output_directory(&options.directory)?;
    for seq in 1..=MAX_LOG_NAME_TRIES {
        let context = LogNameContext {
            host,
            address,
            time,
            seq,
        };
        let name = log_file_name(&options.name_template, &context);
        let path = options.directory.join(format!("{name}.log"));
        match create_private_file(&path) {
            Ok(file) => return Ok((path, file)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "every log file name the template gives is taken",
    ))
}

struct LogWriter {
    path: PathBuf,
    file: io::BufWriter<File>,
    text: TerminalLogText,
    ready: String,
    /// Set when lines start with their time.
    clock: Option<LogClock>,
    /// When the first output of the line still pending in `text` arrived.
    pending_since: Option<DateTime<FixedOffset>>,
    /// Whether the next text written starts a line.
    at_line_start: bool,
    stamped: String,
    // Declared after `file`, so the file is closed before cleaning up.
    _listed: Option<OpenLog>,
}

impl LogWriter {
    fn new(
        options: &LogOptions,
        host: &str,
        address: Option<&str>,
        clock: LogClock,
    ) -> io::Result<Self> {
        let (path, file) = create_log_file(options, host, address, clock())?;
        let listed = options
            .logs
            .as_ref()
            .map(|logs| logs.opened(&path, options.retention));
        Ok(Self {
            path,
            file: io::BufWriter::with_capacity(64 * 1024, file),
            text: TerminalLogText::default(),
            ready: String::new(),
            clock: options.timestamps.then_some(clock),
            pending_since: None,
            at_line_start: true,
            stamped: String::new(),
            _listed: listed,
        })
    }

    fn write(&mut self, bytes: &[u8]) -> io::Result<()> {
        let now = self.now();
        // Bound the scratch buffer even when a producer hands us a large burst.
        for chunk in bytes.chunks(MAX_OUTPUT_CHUNK) {
            self.text.feed(chunk, &mut self.ready);
            self.flush_ready(now)?;
        }
        self.file.flush()
    }

    fn finish_line(&mut self, newline: bool) -> io::Result<()> {
        let now = self.now();
        self.text.finish(&mut self.ready);
        if newline && !self.ready.is_empty() {
            self.ready.push('\n');
        }
        self.flush_ready(now)?;
        self.file.flush()
    }

    fn now(&self) -> Option<DateTime<FixedOffset>> {
        self.clock.as_ref().map(|clock| clock())
    }

    /// Writes the completed text; with timestamps, each line starts with the
    /// time its first output arrived: the pending line's, then `now` for
    /// lines that started in this chunk.
    fn flush_ready(&mut self, now: Option<DateTime<FixedOffset>>) -> io::Result<()> {
        let Some(now) = now else {
            if !self.ready.is_empty() {
                self.file.write_all(self.ready.as_bytes())?;
                self.ready.clear();
            }
            return Ok(());
        };
        if self.ready.is_empty() {
            return Ok(());
        }
        let mut stamp = self.pending_since.unwrap_or(now);
        // Format `now` once per chunk instead of formatting on every single line.
        let mut now_buf = String::with_capacity(26);
        let _ = std::fmt::Write::write_fmt(
            &mut now_buf,
            format_args!("{}", now.format("[%Y-%m-%d %H:%M:%S%.3f]")),
        );
        let first_buf = if stamp == now {
            None
        } else {
            let mut b = String::with_capacity(26);
            let _ = std::fmt::Write::write_fmt(
                &mut b,
                format_args!("{}", stamp.format("[%Y-%m-%d %H:%M:%S%.3f]")),
            );
            Some(b)
        };
        let mut using_first = first_buf.is_some();

        self.stamped.clear();
        for segment in self.ready.split_inclusive('\n') {
            if self.at_line_start {
                let formatted = if using_first {
                    first_buf.as_deref().unwrap_or(&now_buf)
                } else {
                    &now_buf
                };
                self.stamped.push_str(formatted);
                if segment != "\n" {
                    self.stamped.push(' ');
                }
            }
            self.stamped.push_str(segment);
            self.at_line_start = segment.ends_with('\n');
            if self.at_line_start {
                stamp = now;
                using_first = false;
            }
        }
        self.ready.clear();
        self.pending_since = self.text.has_pending().then_some(stamp);
        self.file.write_all(self.stamped.as_bytes())
    }
}
