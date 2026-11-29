//! What the user sees before approving an agent's file write: a unified diff
//! of the file now at the path and the proposed bytes, or, for a binary file or
//! one too large to compare, each side's size and SHA-256.

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::text_diff::{
    compare_texts, looks_binary, unified_rows, DiffRow, LineEndings, Sides, CONTEXT_LINES,
    DIFF_BUDGET,
};

/// The largest current file read for a review (the File panel's
/// `maxPreviewSize`, Remote edit's limit). A larger one is never read.
pub const PREVIEW_BYTE_LIMIT: u64 = crate::files::READ_FILE_LIMIT;

/// What a write's destination holds now, as read for its review.
pub enum CurrentFile {
    Content(Vec<u8>),
    /// Over `PREVIEW_BYTE_LIMIT`, so not read.
    TooLarge {
        size: u64,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WritePreview {
    /// The file the write replaces; `None` when it creates the file.
    pub current: Option<FileSummary>,
    pub proposed: FileSummary,
    pub body: PreviewBody,
}

#[derive(Debug, Serialize)]
pub struct FileSummary {
    pub size: u64,
    /// Lowercase hex; `None` for a file too large to read.
    pub sha256: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PreviewBody {
    /// Unchanged runs folded to `CONTEXT_LINES` beside each change.
    Diff {
        rows: Vec<DiffRow>,
        added: usize,
        removed: usize,
        identical: bool,
        approximate: bool,
        line_endings: Sides<LineEndings>,
        final_newline: Sides<bool>,
    },
    Binary,
    TooLarge,
}

impl WritePreview {
    /// `current` is `None` for a file that does not exist yet.
    pub fn new(current: Option<&CurrentFile>, proposed: &[u8]) -> Self {
        let proposed_summary = summary(proposed);
        let (current, old) = match current {
            None => (None, Some(&[][..])),
            Some(CurrentFile::TooLarge { size }) => (
                Some(FileSummary {
                    size: *size,
                    sha256: None,
                }),
                None,
            ),
            Some(CurrentFile::Content(bytes)) => (Some(summary(bytes)), Some(&bytes[..])),
        };
        let body = match old {
            None => PreviewBody::TooLarge,
            Some(old) if looks_binary(old) || looks_binary(proposed) => PreviewBody::Binary,
            Some(old) => {
                let comparison = compare_texts(
                    &String::from_utf8_lossy(old),
                    &String::from_utf8_lossy(proposed),
                    DIFF_BUDGET,
                );
                PreviewBody::Diff {
                    rows: unified_rows(comparison.lines, CONTEXT_LINES),
                    added: comparison.added,
                    removed: comparison.removed,
                    identical: comparison.identical,
                    approximate: comparison.approximate,
                    line_endings: comparison.line_endings,
                    final_newline: comparison.final_newline,
                }
            }
        };
        Self {
            current,
            proposed: proposed_summary,
            body,
        }
    }
}

fn summary(bytes: &[u8]) -> FileSummary {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for byte in digest {
        hex.push_str(&format!("{byte:02x}"));
    }
    FileSummary {
        size: bytes.len() as u64,
        sha256: Some(hex),
    }
}
