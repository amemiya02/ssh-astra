//! Whether a file at a destination is the same as its source, judged by
//! metadata alone. Transfers skip the same files; a folder comparison can
//! sort entries with it.

use serde::Serialize;

use super::{FileKind, FileStat};

/// How a destination file compares with its source.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Comparison {
    /// Both are files of the same size, modified at the same second.
    Same,
    /// The size or the modification time differs, either is unknown, or
    /// one of them is not a file.
    Different,
}

/// Compares `source` with `destination` by kind, size and modification time
/// (whole seconds). An unknown time never counts as the same.
pub fn compare(source: &FileStat, destination: &FileStat) -> Comparison {
    let same = source.kind == FileKind::File
        && destination.kind == FileKind::File
        && source.size == destination.size
        && source.modified.is_some()
        && source.modified == destination.modified;
    if same {
        Comparison::Same
    } else {
        Comparison::Different
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(size: u64, modified: Option<u64>) -> FileStat {
        FileStat {
            kind: FileKind::File,
            size,
            modified,
            permissions: Some(0o644),
        }
    }

    #[test]
    fn files_of_the_same_size_and_time_are_the_same() {
        assert_eq!(
            compare(
                &file(10, Some(1_700_000_000)),
                &file(10, Some(1_700_000_000))
            ),
            Comparison::Same
        );
    }

    #[test]
    fn permissions_do_not_count() {
        let mut destination = file(10, Some(5));
        destination.permissions = Some(0o600);
        assert_eq!(compare(&file(10, Some(5)), &destination), Comparison::Same);
    }

    #[test]
    fn a_different_size_or_time_differs() {
        assert_eq!(
            compare(&file(10, Some(5)), &file(11, Some(5))),
            Comparison::Different
        );
        assert_eq!(
            compare(&file(10, Some(5)), &file(10, Some(6))),
            Comparison::Different
        );
    }

    #[test]
    fn an_unknown_time_differs() {
        assert_eq!(
            compare(&file(10, None), &file(10, None)),
            Comparison::Different
        );
        assert_eq!(
            compare(&file(10, Some(5)), &file(10, None)),
            Comparison::Different
        );
    }

    #[test]
    fn a_folder_is_never_the_same_as_a_file() {
        let folder = FileStat {
            kind: FileKind::Dir,
            ..file(0, Some(5))
        };
        assert_eq!(compare(&file(0, Some(5)), &folder), Comparison::Different);
        assert_eq!(compare(&folder, &folder), Comparison::Different);
    }
}
