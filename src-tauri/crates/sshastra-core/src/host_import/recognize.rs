//! Which app an import source comes from, told by its content.
//!
//! A new source is one [`ImportFormat`] variant with its entry in
//! [`ImportFormat::source`] (its layout and the test of its text), plus a
//! sample in `tests/host_import_recognize.rs`.

use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::finalshell::{self, FINALSHELL_CONNECTION_SUFFIX, FINALSHELL_FOLDER_FILE};
use super::{
    csv, decode_text, electerm, mobaxterm, putty, securecrt, windterm, xshell,
    SECURECRT_NON_SESSION_FILES,
};

/// An app whose Hosts can be imported from a file or a folder (the `kind`
/// of an import source over IPC).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ImportFormat {
    Csv,
    Putty,
    Mobaxterm,
    Xshell,
    Securecrt,
    Windterm,
    Finalshell,
    Electerm,
}

/// How a source is chosen: one file, or a folder of session files.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceLayout {
    File,
    /// One session per file whose name ends in `suffix` (lower case, any
    /// case in the name) at any depth, except the files named in `ignored`
    /// (any case). The files named in `described_by` (any case) describe
    /// the folders, and the parser reads them too.
    Folder {
        suffix: &'static str,
        ignored: &'static [&'static str],
        described_by: &'static [&'static str],
    },
}

impl SourceLayout {
    /// `name` is a session file of this folder layout.
    pub fn holds(&self, name: &str) -> bool {
        let Self::Folder {
            suffix, ignored, ..
        } = self
        else {
            return false;
        };
        name.len() > suffix.len()
            && name.to_ascii_lowercase().ends_with(suffix)
            && !ignored.iter().any(|file| file.eq_ignore_ascii_case(name))
    }

    /// `name` is a file the parser of this folder layout reads: a session
    /// file or a file describing folders.
    pub fn reads(&self, name: &str) -> bool {
        let Self::Folder { described_by, .. } = self else {
            return false;
        };
        self.holds(name)
            || described_by
                .iter()
                .any(|file| file.eq_ignore_ascii_case(name))
    }
}

struct Source {
    layout: SourceLayout,
    /// The decoded text of a file (or of one session file) is this source's.
    looks_like: fn(&str) -> bool,
}

impl ImportFormat {
    pub const ALL: &'static [Self] = &[
        Self::Csv,
        Self::Putty,
        Self::Mobaxterm,
        Self::Xshell,
        Self::Securecrt,
        Self::Windterm,
        Self::Finalshell,
        Self::Electerm,
    ];

    fn source(self) -> Source {
        match self {
            Self::Csv => Source {
                layout: SourceLayout::File,
                looks_like: csv::has_host_header,
            },
            Self::Putty => Source {
                layout: SourceLayout::File,
                looks_like: putty::looks_like_export,
            },
            Self::Mobaxterm => Source {
                layout: SourceLayout::File,
                looks_like: mobaxterm::looks_like_export,
            },
            Self::Xshell => Source {
                layout: SourceLayout::Folder {
                    suffix: ".xsh",
                    ignored: &[],
                    described_by: &[],
                },
                looks_like: xshell::looks_like_session,
            },
            Self::Securecrt => Source {
                layout: SourceLayout::Folder {
                    suffix: ".ini",
                    ignored: &SECURECRT_NON_SESSION_FILES,
                    described_by: &[],
                },
                looks_like: securecrt::looks_like_session,
            },
            Self::Windterm => Source {
                layout: SourceLayout::File,
                looks_like: windterm::looks_like_sessions,
            },
            Self::Finalshell => Source {
                layout: SourceLayout::Folder {
                    suffix: FINALSHELL_CONNECTION_SUFFIX,
                    ignored: &[],
                    described_by: &[FINALSHELL_FOLDER_FILE],
                },
                looks_like: finalshell::looks_like_connection,
            },
            Self::Electerm => Source {
                layout: SourceLayout::File,
                looks_like: electerm::looks_like_export,
            },
        }
    }

    pub fn layout(self) -> SourceLayout {
        self.source().layout
    }

    fn looks_like(self, bytes: &[u8]) -> bool {
        decode_text(bytes).is_some_and(|text| (self.source().looks_like)(&text))
    }
}

/// The file source whose content `bytes` is, if any.
pub fn recognize_file(bytes: &[u8]) -> Option<ImportFormat> {
    ImportFormat::ALL
        .iter()
        .copied()
        .filter(|format| format.layout() == SourceLayout::File)
        .find(|format| format.looks_like(bytes))
}

/// The folder source most of these files (paths relative to the folder)
/// are sessions of, if any; the first listed wins a tie.
pub fn recognize_folder<'a>(
    files: impl IntoIterator<Item = (&'a Path, &'a [u8])>,
) -> Option<ImportFormat> {
    let mut sessions: HashMap<ImportFormat, usize> = HashMap::new();
    for (path, bytes) in files {
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        for &format in ImportFormat::ALL {
            if format.layout().holds(name) && format.looks_like(bytes) {
                *sessions.entry(format).or_default() += 1;
            }
        }
    }
    ImportFormat::ALL
        .iter()
        .copied()
        .filter_map(|format| Some((format, *sessions.get(&format)?)))
        .fold(
            None,
            |best: Option<(ImportFormat, usize)>, (format, count)| match best {
                Some((_, most)) if most >= count => best,
                _ => Some((format, count)),
            },
        )
        .map(|(format, _)| format)
}
