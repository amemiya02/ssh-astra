//! Saved Snippets in the app's versioned, atomically replaced JSON file.

use std::collections::HashSet;
use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::fs_util::write_atomically;
use crate::hosts::HostId;

/// v2 adds `steps`; a v1 Snippet is a plain command with none.
pub(crate) const CURRENT_VERSION: u32 = 2;
const EXPORT_FORMAT: &str = "sshastra-snippets";

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct SnippetId(String);

impl SnippetId {
    fn generate() -> Self {
        Self(uuid::Uuid::new_v4().to_string())
    }
}

impl fmt::Display for SnippetId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetDraft {
    pub name: String,
    pub command: String,
    pub group: Option<String>,
    /// Empty means this Snippet is visible for all Hosts and Local terminals.
    #[serde(default)]
    pub host_ids: Vec<HostId>,
    #[serde(default = "default_send_enter")]
    pub send_enter: bool,
    /// A multi-step Snippet's steps, run in order in one Terminal; `command` and `send_enter` are
    /// then unused. Empty for a plain command, which is also what one text step is saved as.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub steps: Vec<SnippetStep>,
}

fn default_send_enter() -> bool {
    true
}

/// The longest a step waits, in seconds.
pub const MAX_STEP_TIMEOUT_SECONDS: u32 = 3600;

/// One step of a multi-step Snippet. The JSON shape (tagged by `type`) is shared by the library
/// file, IPC, export and Backup; keep it stable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SnippetStep {
    /// Types `text` (a template with variables), then Enter if `enter`.
    Text {
        text: String,
        #[serde(default = "default_send_enter")]
        enter: bool,
    },
    /// Presses one key.
    Key { key: SnippetKey },
    /// Waits until `text` appears in the Terminal's output.
    #[serde(rename_all = "camelCase")]
    WaitOutput { text: String, timeout_seconds: u32 },
    /// Waits until the command the previous step typed finishes; a failure stops the run.
    #[serde(rename_all = "camelCase")]
    WaitCommand { timeout_seconds: u32 },
    /// Asks the user `question`; an answer, when it takes one, is typed with Enter.
    Ask {
        question: String,
        #[serde(default)]
        answer: AskAnswer,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SnippetKey {
    Enter,
    Tab,
    Escape,
    Backspace,
    Space,
    Up,
    Down,
    Left,
    Right,
    CtrlC,
    CtrlD,
    CtrlZ,
    CtrlL,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AskAnswer {
    /// Continue or stop.
    #[default]
    None,
    Text,
    /// Typed without echo.
    Secret,
}

impl SnippetStep {
    fn is_complete(&self) -> bool {
        let timeout = |seconds: u32| (1..=MAX_STEP_TIMEOUT_SECONDS).contains(&seconds);
        match self {
            Self::Text { text, enter } => *enter || !text.trim().is_empty(),
            Self::Key { .. } => true,
            Self::WaitOutput {
                text,
                timeout_seconds,
            } => !text.is_empty() && timeout(*timeout_seconds),
            Self::WaitCommand { timeout_seconds } => timeout(*timeout_seconds),
            Self::Ask { question, .. } => !question.trim().is_empty(),
        }
    }
}

impl SnippetDraft {
    fn validate(&self) -> Result<(), SnippetStoreError> {
        if self.name.trim().is_empty() {
            return Err(SnippetStoreError::Invalid("name"));
        }
        if let Some(index) = self.steps.iter().position(|step| !step.is_complete()) {
            return Err(SnippetStoreError::InvalidStep(index + 1));
        }
        if self.steps.is_empty() && self.command.trim().is_empty() {
            return Err(SnippetStoreError::Invalid("command"));
        }
        Ok(())
    }

    fn normalized(mut self) -> Result<Self, SnippetStoreError> {
        self.validate()?;
        self.name = self.name.trim().to_owned();
        self.group = self
            .group
            .map(|group| group.trim().to_owned())
            .filter(|group| !group.is_empty());
        let mut seen = HashSet::new();
        self.host_ids.retain(|id| seen.insert(id.clone()));
        if let [SnippetStep::Text { text, enter }] = self.steps.as_slice() {
            self.command = text.clone();
            self.send_enter = *enter;
            self.steps.clear();
        } else if !self.steps.is_empty() {
            self.command.clear();
            for step in &mut self.steps {
                if let SnippetStep::Ask { question, .. } = step {
                    *question = question.trim().to_owned();
                }
            }
        }
        Ok(self)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Snippet {
    pub id: SnippetId,
    #[serde(flatten)]
    pub draft: SnippetDraft,
}

#[derive(Debug, Serialize)]
pub struct SnippetImportReport {
    pub added: Vec<Snippet>,
    pub skipped: Vec<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum SnippetStoreError {
    #[error("could not access Snippets at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("the Snippet file is damaged: {0}")]
    Corrupt(String),
    #[error("unsupported Snippet file format version {0}")]
    UnsupportedVersion(u32),
    #[error("{0} is required")]
    Invalid(&'static str),
    #[error("step {0} is incomplete")]
    InvalidStep(usize),
    #[error("no such Snippet: {0}")]
    NotFound(SnippetId),
}

#[derive(Deserialize)]
struct FileVersion {
    format: Option<String>,
    version: u32,
}

#[derive(Deserialize)]
struct FileV1To2 {
    snippets: Vec<Snippet>,
}

#[derive(Serialize)]
struct FileRef<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    format: Option<&'static str>,
    version: u32,
    snippets: &'a [Snippet],
}

pub struct SnippetStore {
    path: PathBuf,
    snippets: Vec<Snippet>,
    generation: u64,
}

impl SnippetStore {
    /// Open the file without changing it. A missing file starts an empty library.
    pub fn open(path: impl Into<PathBuf>) -> Result<Self, SnippetStoreError> {
        let path = path.into();
        let snippets = match fs::read(&path) {
            Ok(bytes) => migrate(&bytes)?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => Vec::new(),
            Err(source) => return Err(SnippetStoreError::Io { path, source }),
        };
        Ok(Self {
            path,
            snippets,
            generation: 0,
        })
    }

    /// Counts the saves since the store was opened, so that a sync round can
    /// tell whether the Snippets changed while it ran.
    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn list(&self) -> &[Snippet] {
        &self.snippets
    }

    pub fn upsert(
        &mut self,
        id: Option<SnippetId>,
        draft: SnippetDraft,
    ) -> Result<Snippet, SnippetStoreError> {
        let draft = draft.normalized()?;
        let mut snippets = self.snippets.clone();
        let snippet = match id {
            None => {
                let snippet = Snippet {
                    id: SnippetId::generate(),
                    draft,
                };
                snippets.push(snippet.clone());
                snippet
            }
            Some(id) => {
                let index = self.index(&id)?;
                let snippet = Snippet { id, draft };
                snippets[index] = snippet.clone();
                snippet
            }
        };
        self.save(snippets)?;
        Ok(snippet)
    }

    pub fn delete(&mut self, id: &SnippetId) -> Result<(), SnippetStoreError> {
        let index = self.index(id)?;
        let mut snippets = self.snippets.clone();
        snippets.remove(index);
        self.save(snippets)
    }

    /// Export the full Snippet library, including Snippets scoped to other Hosts.
    pub fn export_to(&self, path: &Path) -> Result<(), SnippetStoreError> {
        write_file(path, &self.snippets, Some(EXPORT_FORMAT))
    }

    /// Import a valid Snippet file, skipping names already taken in the library or file.
    pub fn import_from(&mut self, path: &Path) -> Result<SnippetImportReport, SnippetStoreError> {
        let bytes = fs::read(path).map_err(|source| SnippetStoreError::Io {
            path: path.to_owned(),
            source,
        })?;
        let incoming = parse_file(&bytes)?;
        let mut names: HashSet<_> = self
            .snippets
            .iter()
            .map(|snippet| snippet.draft.name.trim().to_owned())
            .collect();
        let mut added = Vec::new();
        let mut skipped = Vec::new();
        for (index, snippet) in incoming.into_iter().enumerate() {
            if snippet.id.0.is_empty() {
                return Err(SnippetStoreError::Corrupt(format!(
                    "Snippet {} is missing its ID",
                    index + 1
                )));
            }
            let draft = snippet.draft.normalized().map_err(|error| {
                SnippetStoreError::Corrupt(format!("Snippet {}: {error}", index + 1))
            })?;
            if names.insert(draft.name.clone()) {
                added.push(Snippet {
                    id: SnippetId::generate(),
                    draft,
                });
            } else {
                skipped.push(draft.name);
            }
        }
        if !added.is_empty() {
            let mut next = self.snippets.clone();
            next.extend(added.iter().cloned());
            self.save(next)?;
        }
        Ok(SnippetImportReport { added, skipped })
    }

    /// Replaces the whole library with `snippets` (from a Backup or the Sync
    /// target, in display order) and saves once. Nothing changes if one is
    /// incomplete or two share an id.
    pub fn replace_synced(&mut self, snippets: Vec<Snippet>) -> Result<(), SnippetStoreError> {
        check_library(&snippets)?;
        self.save(snippets)
    }

    fn index(&self, id: &SnippetId) -> Result<usize, SnippetStoreError> {
        self.snippets
            .iter()
            .position(|snippet| &snippet.id == id)
            .ok_or_else(|| SnippetStoreError::NotFound(id.clone()))
    }

    fn save(&mut self, snippets: Vec<Snippet>) -> Result<(), SnippetStoreError> {
        write_file(&self.path, &snippets, None)?;
        self.snippets = snippets;
        self.generation += 1;
        Ok(())
    }
}

fn write_file(
    path: &Path,
    snippets: &[Snippet],
    format: Option<&'static str>,
) -> Result<(), SnippetStoreError> {
    let bytes = serde_json::to_vec_pretty(&FileRef {
        format,
        version: CURRENT_VERSION,
        snippets,
    })
    .map_err(|error| SnippetStoreError::Corrupt(error.to_string()))?;
    write_atomically(path, &bytes).map_err(|source| SnippetStoreError::Io {
        path: path.to_owned(),
        source,
    })
}

fn parse_file(bytes: &[u8]) -> Result<Vec<Snippet>, SnippetStoreError> {
    let corrupt = |error: serde_json::Error| SnippetStoreError::Corrupt(error.to_string());
    let FileVersion { format, version } = serde_json::from_slice(bytes).map_err(corrupt)?;
    if let Some(other) = format.filter(|format| format != EXPORT_FORMAT) {
        return Err(SnippetStoreError::Corrupt(format!(
            "not an sshastra Snippet library (format {other:?})"
        )));
    }
    match version {
        // v2 only added `steps`, which a v1 Snippet reads as none.
        1 | 2 => Ok(serde_json::from_slice::<FileV1To2>(bytes)
            .map_err(corrupt)?
            .snippets),
        other => Err(SnippetStoreError::UnsupportedVersion(other)),
    }
}

/// Snippets as a document of `version` holds them (the Snippet file schema of
/// that version).
pub(crate) fn decode_synced(
    version: u32,
    snippets: Vec<serde_json::Value>,
) -> Result<Vec<Snippet>, SnippetStoreError> {
    let bytes = serde_json::json!({ "version": version, "snippets": snippets }).to_string();
    migrate(bytes.as_bytes())
}

fn migrate(bytes: &[u8]) -> Result<Vec<Snippet>, SnippetStoreError> {
    let snippets = parse_file(bytes)?;
    check_library(&snippets)?;
    Ok(snippets)
}

fn check_library(snippets: &[Snippet]) -> Result<(), SnippetStoreError> {
    let mut ids = HashSet::new();
    for snippet in snippets {
        if snippet.id.0.is_empty() || !ids.insert(&snippet.id) {
            return Err(SnippetStoreError::Corrupt(
                "missing or duplicate Snippet ID".into(),
            ));
        }
        snippet
            .draft
            .validate()
            .map_err(|error| SnippetStoreError::Corrupt(error.to_string()))?;
    }
    Ok(())
}
