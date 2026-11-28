//! Saving text the front end hands over (a Terminal's screen) to a path the
//! user picked in the save dialog.

use std::path::PathBuf;

use crate::error::CommandResult;

#[tauri::command]
pub async fn text_file_save(path: PathBuf, text: String) -> CommandResult<()> {
    tauri::async_runtime::spawn_blocking(move || sshastra_core::text_file::save_text(&path, &text))
        .await
        .map_err(std::io::Error::other)??;
    Ok(())
}
