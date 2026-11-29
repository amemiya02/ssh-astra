//! Reading a chosen import source from disk: a file, or a folder of session
//! files read through bounded, link-refusing snapshots, then parsed by its
//! format's parser.

use std::path::Path;

use serde::Serialize;

use super::session_folder::{read_session_folder, SkipReason};
use super::{
    decode_text, parse_csv, parse_electerm, parse_finalshell, parse_mobaxterm, parse_putty,
    parse_securecrt, parse_windterm, parse_xshell, recognize_file, recognize_folder, ImportFormat,
    ImportIssue, ImportProblem, ParsedConfig,
};

/// Which app the chosen file or folder comes from, told by its content.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecognizedSource {
    pub folder: bool,
    /// `None`: no source recognized it, so the user chooses.
    pub format: Option<ImportFormat>,
}

/// Tells which source the file or folder at `path` is, reading it only.
pub fn recognize_path(path: &Path) -> std::io::Result<RecognizedSource> {
    if !std::fs::metadata(path)?.is_dir() {
        return Ok(RecognizedSource {
            folder: false,
            format: recognize_file(&std::fs::read(path)?),
        });
    }
    let layouts: Vec<_> = ImportFormat::ALL
        .iter()
        .map(|format| format.layout())
        .collect();
    let snapshot = read_session_folder(path, &|name| {
        layouts.iter().any(|layout| layout.holds(name))
    })?;
    Ok(RecognizedSource {
        folder: true,
        format: recognize_folder(
            snapshot
                .files
                .iter()
                .map(|(path, bytes)| (path.as_path(), bytes.as_slice())),
        ),
    })
}

/// A folder source's files, as its parser reads them.
type Files<'a> = &'a [(std::path::PathBuf, Vec<u8>)];

fn pairs(files: Files<'_>) -> impl Iterator<Item = (&Path, &[u8])> {
    files
        .iter()
        .map(|(path, bytes)| (path.as_path(), bytes.as_slice()))
}

impl ImportFormat {
    /// Reads the source at `path` (a file, or a folder for a folder layout)
    /// and parses it; `local_user` is the user name where a session names
    /// none. A text that cannot be decoded is `InvalidData`.
    pub fn read(self, path: &Path, local_user: &str) -> std::io::Result<ParsedConfig> {
        Ok(match self {
            Self::Csv => {
                let bytes = std::fs::read(path)?;
                let text = decode_text(&bytes).ok_or_else(|| {
                    std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "the file's text does not match its byte order mark",
                    )
                })?;
                parse_csv(&text)
            }
            Self::Putty => parse_putty(&std::fs::read(path)?, local_user),
            Self::Mobaxterm => parse_mobaxterm(&std::fs::read(path)?, local_user),
            Self::Windterm => parse_windterm(&std::fs::read(path)?, local_user),
            Self::Electerm => parse_electerm(&std::fs::read(path)?, local_user),
            Self::Xshell => self.read_folder(
                path,
                |files| parse_xshell(pairs(files), local_user),
                [ImportProblem::XshellFile, ImportProblem::XshellFolderLimit],
            )?,
            Self::Securecrt => self.read_folder(
                path,
                |files| parse_securecrt(pairs(files), local_user),
                [
                    ImportProblem::SecurecrtFile,
                    ImportProblem::SecurecrtFolderLimit,
                ],
            )?,
            Self::Finalshell => self.read_folder(
                path,
                |files| parse_finalshell(pairs(files), local_user),
                [
                    ImportProblem::FinalshellFile,
                    ImportProblem::FinalshellFolderLimit,
                ],
            )?,
        })
    }

    /// Reads the folder's files for `parse` and adds an issue for each file
    /// left out: `[unreadable, over a limit]`.
    fn read_folder(
        self,
        path: &Path,
        parse: impl FnOnce(Files<'_>) -> ParsedConfig,
        [unreadable, limit]: [ImportProblem; 2],
    ) -> std::io::Result<ParsedConfig> {
        let layout = self.layout();
        let snapshot = read_session_folder(path, &|name| layout.reads(name))?;
        let mut parsed = parse(&snapshot.files);
        parsed
            .issues
            .extend(snapshot.skipped.into_iter().map(|(path, reason)| {
                ImportIssue {
                    entry: path
                        .iter()
                        .map(|part| part.to_str())
                        .collect::<Option<Vec<_>>>()
                        .map(|parts| parts.join("/"))
                        .filter(|name| !name.chars().any(char::is_control))
                        .unwrap_or_default(),
                    line: None,
                    dropped: true,
                    problem: match reason {
                        SkipReason::Unreadable => unreadable.clone(),
                        SkipReason::Limit => limit.clone(),
                    },
                }
            }));
        Ok(parsed)
    }
}
