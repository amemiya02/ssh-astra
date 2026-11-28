//! `start`: check the directories, then detach a daemon from the SSH session
//! and wait until its socket listens.

use std::fs;
use std::io::Read;
use std::os::fd::OwnedFd;
use std::path::PathBuf;

use super::daemon::{self, Setup};
use super::{dirs, sys, Options, MAX_SOCKET_PATH};

pub fn run(options: Options) -> Result<(), String> {
    unsafe { libc::umask(0o077) };
    let (home, shell) = sys::user()?;
    let dir = match options.dir {
        Some(dir) => std::path::absolute(&dir).map_err(|e| format!("{}: {e}", dir.display()))?,
        None => home.join(".sshastra"),
    };
    dirs::ensure_private(&dir)?;
    let run = dir.join("run");
    dirs::ensure_private(&run)?;

    let socket = run.join(format!("{}.sock", options.id));
    if socket.as_os_str().len() > MAX_SOCKET_PATH {
        return Err(format!(
            "the socket path {} is longer than {MAX_SOCKET_PATH} bytes",
            socket.display()
        ));
    }
    if fs::symlink_metadata(&socket).is_ok() {
        return Err(format!(
            "a Durable Terminal with id {} already exists",
            options.id
        ));
    }
    let setup = Setup {
        size: options.size,
        ring: options.ring,
        watch: options.watch,
        home,
        shell,
        exit_file: run.join(format!("{}.exit", options.id)),
        socket: socket.clone(),
    };

    let (status_read, status_write) = sys::pipe().map_err(|e| format!("pipe: {e}"))?;
    let first = sys::fork().map_err(|e| format!("fork: {e}"))?;
    if first == 0 {
        drop(status_read);
        detach(setup, status_write);
    }
    drop(status_write);
    unsafe { libc::waitpid(first, std::ptr::null_mut(), 0) };
    report(status_read, socket)
}

/// In the first child: a new session, then a second fork so the daemon is
/// neither a session leader (it can never get a controlling terminal) nor a
/// child of sshd. Never returns.
fn detach(setup: Setup, status: OwnedFd) -> ! {
    unsafe { libc::setsid() };
    match sys::fork() {
        Ok(0) => {
            let code = daemon::run(setup, status);
            unsafe { libc::_exit(code) }
        }
        _ => unsafe { libc::_exit(0) },
    }
}

/// Waits for the daemon's `ready <pid>` or `error <reason>` line.
fn report(status: OwnedFd, socket: PathBuf) -> Result<(), String> {
    let mut line = String::new();
    let _ = fs::File::from(status).read_to_string(&mut line);
    let line = line.trim_end();
    if let Some(pid) = line.strip_prefix("ready ") {
        println!("ready {} {pid}", socket.display());
        Ok(())
    } else if let Some(reason) = line.strip_prefix("error ") {
        Err(reason.to_owned())
    } else {
        Err("the helper ended before it was ready".to_owned())
    }
}
