//! `status`: whether a Durable Terminal is still running, for an app that
//! could not attach to it (ADR 0004). Prints one line:
//!
//! - `running`: its socket accepts connections.
//! - `exit <code>`: it ended with that code; its `.exit` file is removed.
//! - `ended`: it is gone without a code (the helper was killed or the Host
//!   restarted); a socket nobody listens on any more is removed.

use std::fs;
use std::io::ErrorKind;
use std::os::unix::fs::FileTypeExt;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;

use super::{dirs, sys};

pub fn run(id: &str, dir: Option<PathBuf>) -> Result<(), String> {
    let dir = match dir {
        Some(dir) => dir,
        None => sys::user()?.0.join(".sshastra"),
    };
    let run = dir.join("run");
    match dirs::check_private(&dir).and_then(|()| dirs::check_private(&run)) {
        Ok(()) => {}
        // No run directory: nothing of it is left.
        Err(_) if !run.exists() => {
            println!("ended");
            return Ok(());
        }
        Err(reason) => return Err(reason),
    }
    let socket = run.join(format!("{id}.sock"));
    if UnixStream::connect(&socket).is_ok() {
        println!("running");
        return Ok(());
    }
    let exit_file = run.join(format!("{id}.exit"));
    let code = match fs::read_to_string(&exit_file) {
        Ok(text) => text.trim().parse::<i32>().ok(),
        Err(e) if e.kind() == ErrorKind::NotFound => None,
        Err(e) => return Err(format!("cannot read {}: {e}", exit_file.display())),
    };
    if fs::symlink_metadata(&socket).is_ok_and(|meta| meta.file_type().is_socket()) {
        let _ = fs::remove_file(&socket);
    }
    let _ = fs::remove_file(&exit_file);
    match code {
        Some(code) => println!("exit {code}"),
        None => println!("ended"),
    }
    Ok(())
}
