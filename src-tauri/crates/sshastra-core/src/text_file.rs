//! Text the user saves to a file of their choosing, such as a Terminal's
//! screen (the front end reads it from the screen and picks the path).

use std::io;
use std::path::Path;

use crate::fs_util::write_atomically_private;

/// Writes `text` to `path`, replacing any file there in one step. The file
/// is readable by its owner only: a screen can hold anything a shell printed.
pub fn save_text(path: &Path, text: &str) -> io::Result<()> {
    write_atomically_private(path, text.as_bytes())
}
