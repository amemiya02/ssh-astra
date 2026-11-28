//! Thin wrappers over the `libc` calls the helper needs.

use std::ffi::{CStr, OsString};
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStringExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use sshastra_terminal_helper::protocol::Size;

fn check(result: libc::c_int) -> io::Result<libc::c_int> {
    if result == -1 {
        Err(io::Error::last_os_error())
    } else {
        Ok(result)
    }
}

/// The user's home directory and login shell from the password database.
/// A static build has no NSS modules, so users that only a directory
/// service knows fall back to `$HOME` and `$SHELL`, which sshd set from it.
pub fn user() -> Result<(PathBuf, PathBuf), String> {
    let mut entry: libc::passwd = unsafe { std::mem::zeroed() };
    let mut found: *mut libc::passwd = std::ptr::null_mut();
    let mut buf = vec![0 as libc::c_char; 16 * 1024];
    let rc = unsafe {
        libc::getpwuid_r(
            libc::getuid(),
            &mut entry,
            buf.as_mut_ptr(),
            buf.len(),
            &mut found,
        )
    };
    let field = |ptr: *const libc::c_char| {
        (!ptr.is_null())
            .then(|| unsafe { CStr::from_ptr(ptr) }.to_bytes().to_vec())
            .filter(|bytes| !bytes.is_empty())
            .map(|bytes| PathBuf::from(OsString::from_vec(bytes)))
    };
    let (home, shell) = if rc == 0 && !found.is_null() {
        (field(entry.pw_dir), field(entry.pw_shell))
    } else {
        (
            std::env::var_os("HOME")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from),
            std::env::var_os("SHELL")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from),
        )
    };
    let home = home.ok_or("cannot find the home directory")?;
    Ok((home, shell.unwrap_or_else(|| PathBuf::from("/bin/sh"))))
}

pub fn pipe() -> io::Result<(OwnedFd, OwnedFd)> {
    let mut fds = [0; 2];
    check(unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) })?;
    Ok(unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) })
}

pub fn set_nonblocking(fd: RawFd) -> io::Result<()> {
    let flags = check(unsafe { libc::fcntl(fd, libc::F_GETFL) })?;
    check(unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) })?;
    Ok(())
}

pub fn fork() -> io::Result<libc::pid_t> {
    check(unsafe { libc::fork() })
}

/// A new PTY of `size`: (master, slave), both close-on-exec.
pub fn openpty(size: Size) -> io::Result<(OwnedFd, OwnedFd)> {
    let (mut master, mut slave) = (0, 0);
    let winsize = winsize(size);
    check(unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null(),
            &winsize,
        )
    })?;
    let (master, slave) = unsafe { (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) };
    for fd in [&master, &slave] {
        check(unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) })?;
    }
    set_nonblocking(master.as_raw_fd())?;
    Ok((master, slave))
}

fn winsize(size: Size) -> libc::winsize {
    libc::winsize {
        ws_row: size.rows,
        ws_col: size.cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    }
}

pub fn set_size(pty: RawFd, size: Size) {
    if size.cols > 0 && size.rows > 0 {
        unsafe { libc::ioctl(pty, libc::TIOCSWINSZ, &winsize(size)) };
    }
}

/// The foreground process group of the PTY, if it has one.
pub fn foreground_group(pty: RawFd) -> Option<libc::pid_t> {
    let group = unsafe { libc::tcgetpgrp(pty) };
    (group > 0).then_some(group)
}

/// The uid of the process at the other end of a Unix socket.
pub fn peer_uid(fd: RawFd) -> Option<libc::uid_t> {
    let mut cred = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        )
    };
    (rc == 0).then_some(cred.uid)
}

/// Points stdin, stdout and stderr at `/dev/null`.
pub fn null_stdio() -> io::Result<()> {
    let null = check(unsafe { libc::open(c"/dev/null".as_ptr(), libc::O_RDWR) })?;
    for fd in 0..3 {
        check(unsafe { libc::dup2(null, fd) })?;
    }
    if null > 2 {
        unsafe { libc::close(null) };
    }
    Ok(())
}

/// The write end of the self-pipe the signal handler reports to.
static SIGNAL_PIPE: AtomicI32 = AtomicI32::new(-1);

extern "C" fn on_signal(signal: libc::c_int) {
    let fd = SIGNAL_PIPE.load(Ordering::Relaxed);
    if fd >= 0 {
        let byte = signal as u8;
        // Async-signal-safe; a full pipe already holds a wake-up.
        unsafe { libc::write(fd, (&byte as *const u8).cast(), 1) };
    }
}

/// Reports `signals` as single bytes (the signal number) on the returned
/// non-blocking pipe, and ignores `SIGHUP` and `SIGPIPE`.
pub fn signal_pipe(signals: &[libc::c_int]) -> io::Result<OwnedFd> {
    let (read, write) = pipe()?;
    set_nonblocking(read.as_raw_fd())?;
    set_nonblocking(write.as_raw_fd())?;
    SIGNAL_PIPE.store(write.as_raw_fd(), Ordering::Relaxed);
    std::mem::forget(write);
    unsafe {
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        for &signal in signals {
            let mut action: libc::sigaction = std::mem::zeroed();
            action.sa_sigaction = on_signal as *const () as libc::sighandler_t;
            action.sa_flags = libc::SA_RESTART | libc::SA_NOCLDSTOP;
            libc::sigemptyset(&mut action.sa_mask);
            check(libc::sigaction(signal, &action, std::ptr::null_mut()))?;
        }
    }
    Ok(read)
}

/// For a child about to exec: every signal back to its default, none blocked.
/// Ignored signals survive `exec`, so this matters for `SIGHUP`/`SIGPIPE`.
pub fn reset_signals() {
    unsafe {
        for signal in [libc::SIGHUP, libc::SIGPIPE, libc::SIGCHLD, libc::SIGTERM] {
            libc::signal(signal, libc::SIG_DFL);
        }
        let mut none: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut none);
        libc::sigprocmask(libc::SIG_SETMASK, &none, std::ptr::null_mut());
    }
}

/// The exit code of `pid` if it has ended: its status, or 128 + the signal.
pub fn try_wait(pid: libc::pid_t) -> Option<i32> {
    let mut status = 0;
    let rc = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
    if rc != pid {
        return None;
    }
    Some(if libc::WIFEXITED(status) {
        libc::WEXITSTATUS(status)
    } else {
        128 + libc::WTERMSIG(status)
    })
}

pub fn kill(pid: libc::pid_t, signal: libc::c_int) {
    unsafe { libc::kill(pid, signal) };
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}
