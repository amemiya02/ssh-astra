//! What the user sees before approving an agent's file write: a unified diff
//! of the file now at the path and the proposed bytes, or, when either side is
//! not UTF-8 text, each side's size and SHA-256. A current file too large to
//! read is too large to back up, so such a write is refused before review.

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
#[derive(Debug)]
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
    /// The path the write goes to when the requested one is a link to it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub writes_to: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct FileSummary {
    pub size: u64,
    /// Lowercase hex.
    pub sha256: String,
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
    /// Either side is not UTF-8 text (binary, or another encoding).
    Binary,
}

impl WritePreview {
    /// `current` is `None` for a file that does not exist yet; `writes_to` is
    /// the path a link at the requested one leads to.
    pub fn new(current: Option<&[u8]>, proposed: &[u8], writes_to: Option<String>) -> Self {
        let old = current.unwrap_or_default();
        let text = |bytes: &[u8]| !looks_binary(bytes) && std::str::from_utf8(bytes).is_ok();
        let body = match (std::str::from_utf8(old), std::str::from_utf8(proposed)) {
            (Ok(old_text), Ok(new_text)) if text(old) && text(proposed) => {
                let comparison = compare_texts(old_text, new_text, DIFF_BUDGET);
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
            _ => PreviewBody::Binary,
        };
        Self {
            current: current.map(summary),
            proposed: summary(proposed),
            body,
            writes_to,
        }
    }
}

/// Lowercase hex SHA-256 of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for byte in digest {
        hex.push_str(&format!("{byte:02x}"));
    }
    hex
}

fn summary(bytes: &[u8]) -> FileSummary {
    FileSummary {
        size: bytes.len() as u64,
        sha256: sha256_hex(bytes),
    }
}
