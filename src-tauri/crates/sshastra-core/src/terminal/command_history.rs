//! Command history is local to this app and stored separately from Host exports.
//!
//! Each saved Host has one file: `{ "version": 2, "commands": [HistoryEntry] }`, most recently
//! used first. Version 1 (v0.4.0) was a bare array of command lines, newest first; it is read as
//! entries used once, last used at the file's modification time (a millisecond apart, so the
//! order holds), and saved as version 2 on the next change.

use std::fmt::Write as _;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::TerminalSettings;
use crate::fs_util::write_atomically_private;
use crate::hosts::{HostId, HostStore};

const MAX_COMMANDS_PER_HOST: usize = 5_000;
const VERSION: u32 = 2;
const DAY_MS: u64 = 24 * 60 * 60 * 1000;

/// One recorded command line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub command: String,
    /// How many times it was recorded.
    pub count: u32,
    /// When it was last recorded, in Unix milliseconds.
    pub last_used: u64,
}

#[derive(Serialize)]
struct HistoryFile<'a> {
    version: u32,
    commands: &'a [HistoryEntry],
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Stored {
    V1(Vec<String>),
    Versioned {
        version: u32,
        commands: Vec<HistoryEntry>,
    },
}

type Clock = Box<dyn Fn() -> u64 + Send + Sync>;

pub struct CommandHistory {
    directory: PathBuf,
    /// Serialize the read, update and replace with other writes and clears.
    writes: std::sync::Mutex<()>,
    /// The current time in Unix milliseconds.
    now: Clock,
}

impl CommandHistory {
    /// Uses `directory` when recording starts. Opening alone creates nothing.
    pub fn new(directory: PathBuf) -> Self {
        Self::with_clock(directory, || unix_millis(SystemTime::now()))
    }

    /// Like [`Self::new`], reading the time (Unix milliseconds) from `now`.
    pub fn with_clock(directory: PathBuf, now: impl Fn() -> u64 + Send + Sync + 'static) -> Self {
        Self {
            directory,
            writes: std::sync::Mutex::new(()),
            now: Box::new(now),
        }
    }

    /// Returns a saved Host's commands, most recently used first, dropping (from the file too)
    /// those unused for longer than `settings.command_history_days`.
    pub fn list(
        &self,
        settings: &TerminalSettings,
        host: &HostId,
    ) -> io::Result<Vec<HistoryEntry>> {
        let _lock = self.lock();
        let path = self.path(host);
        let mut commands = read(&path)?;
        if self.forget_expired(settings, &mut commands) {
            save(&path, &commands)?;
        }
        Ok(commands)
    }

    /// Returns whether a Shell integration command line changed a saved Host's history.
    pub fn record(
        &self,
        settings: &TerminalSettings,
        hosts: &HostStore,
        host: &HostId,
        command: &str,
    ) -> io::Result<bool> {
        if !settings.command_history
            || !settings.shell_integration
            || command.is_empty()
            || command.starts_with(' ')
            || hosts.get(host).is_none()
        {
            return Ok(false);
        }

        let _lock = self.lock();
        let path = self.path(host);
        let mut commands = read(&path)?;
        self.forget_expired(settings, &mut commands);
        let count = match commands.iter().position(|entry| entry.command == command) {
            Some(index) => commands.remove(index).count.saturating_add(1),
            None => 1,
        };
        commands.truncate(MAX_COMMANDS_PER_HOST - 1);
        commands.insert(
            0,
            HistoryEntry {
                command: command.to_owned(),
                count,
                last_used: (self.now)(),
            },
        );
        save(&path, &commands)?;
        Ok(true)
    }

    /// Forgets one command line. Returns whether the history had it.
    pub fn remove(&self, host: &HostId, command: &str) -> io::Result<bool> {
        let _lock = self.lock();
        let path = self.path(host);
        let mut commands = read(&path)?;
        let before = commands.len();
        commands.retain(|entry| entry.command != command);
        if commands.len() == before {
            return Ok(false);
        }
        save(&path, &commands)?;
        Ok(true)
    }

    /// Removes the saved Host's file. Clearing missing history creates nothing.
    pub fn clear(&self, host: &HostId) -> io::Result<()> {
        let _lock = self.lock();
        remove_file(&self.path(host))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, ()> {
        self.writes.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Drops commands unused for longer than the retention period (at least a day). Returns
    /// whether there were any.
    fn forget_expired(
        &self,
        settings: &TerminalSettings,
        commands: &mut Vec<HistoryEntry>,
    ) -> bool {
        let keep = u64::from(settings.command_history_days.max(1)) * DAY_MS;
        let oldest = (self.now)().saturating_sub(keep);
        let before = commands.len();
        commands.retain(|entry| entry.last_used >= oldest);
        commands.len() != before
    }

    fn path(&self, host: &HostId) -> PathBuf {
        // Host IDs from old stores can be arbitrary strings. Never use them as path components.
        let mut filename = String::with_capacity(69);
        for byte in Sha256::digest(host.to_string().as_bytes()) {
            write!(filename, "{byte:02x}").expect("writing to a String cannot fail");
        }
        filename.push_str(".json");
        self.directory.join(filename)
    }
}

fn unix_millis(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH).map_or(0, |since| {
        u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
    })
}

fn read(path: &Path) -> io::Result<Vec<HistoryEntry>> {
    let contents = match fs::read(path) {
        Ok(contents) => contents,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let damaged = |message: &str| io::Error::new(io::ErrorKind::InvalidData, message.to_owned());
    match serde_json::from_slice(&contents) {
        Ok(Stored::V1(lines)) => {
            let modified = fs::metadata(path)
                .and_then(|metadata| metadata.modified())
                .map_or_else(|_| unix_millis(SystemTime::now()), unix_millis);
            Ok(lines
                .into_iter()
                .zip(0u64..)
                .map(|(command, index)| HistoryEntry {
                    command,
                    count: 1,
                    last_used: modified.saturating_sub(index),
                })
                .collect())
        }
        Ok(Stored::Versioned { version, commands }) if version == VERSION => Ok(commands),
        Ok(Stored::Versioned { .. }) => Err(damaged(
            "the Command history file was written by a newer version",
        )),
        Err(_) => Err(damaged("the Command history file is damaged")),
    }
}

/// Writes `commands`, or removes the file when there are none.
fn save(path: &Path, commands: &[HistoryEntry]) -> io::Result<()> {
    if commands.is_empty() {
        return remove_file(path);
    }
    let file = HistoryFile {
        version: VERSION,
        commands,
    };
    let contents = serde_json::to_vec_pretty(&file).map_err(io::Error::other)?;
    write_atomically_private(path, &contents)
}

fn remove_file(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}
