//! `attach`: relays stdin and stdout to a running helper's socket unchanged,
//! for Hosts that refuse `direct-streamlocal` channels (ADR 0004). The app
//! runs it on an exec channel and speaks the same frames through it. It ends
//! when either side closes.

use std::io::{self, ErrorKind, Read, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;

use super::{dirs, sys};

/// What may wait in one direction before the relay stops reading its source.
const BUFFER: usize = 64 * 1024;

pub fn run(id: &str, dir: Option<PathBuf>) -> Result<(), String> {
    let dir = match dir {
        Some(dir) => dir,
        None => sys::user()?.0.join(".sshastra"),
    };
    let run = dir.join("run");
    dirs::check_private(&dir)?;
    dirs::check_private(&run)?;
    let socket = run.join(format!("{id}.sock"));
    let stream = UnixStream::connect(&socket)
        .map_err(|e| format!("no Durable Terminal {id} is running: {e}"))?;
    unsafe { libc::signal(libc::SIGPIPE, libc::SIG_IGN) };
    for fd in [0, 1, stream.as_raw_fd()] {
        sys::set_nonblocking(fd).map_err(|e| format!("non-blocking: {e}"))?;
    }
    relay(stream).map_err(|e| format!("relay: {e}"))
}

/// One direction: bytes read from `from`, waiting to be written to `to`.
struct Pipe {
    from: RawFd,
    to: RawFd,
    buf: Vec<u8>,
    eof: bool,
}

impl Pipe {
    fn wants_read(&self) -> bool {
        !self.eof && self.buf.len() < BUFFER
    }

    /// Done once its source ended and everything read was written.
    fn done(&self) -> bool {
        self.eof && self.buf.is_empty()
    }

    fn read(&mut self) -> io::Result<()> {
        let mut chunk = [0u8; BUFFER];
        let room = BUFFER - self.buf.len();
        match fd_read(self.from, &mut chunk[..room]) {
            Ok(0) => self.eof = true,
            Ok(n) => self.buf.extend_from_slice(&chunk[..n]),
            Err(e) if e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::Interrupted => {}
            // A source that fails is as good as closed.
            Err(_) => self.eof = true,
        }
        Ok(())
    }

    fn write(&mut self) -> io::Result<()> {
        match fd_write(self.to, &self.buf) {
            Ok(n) => {
                self.buf.drain(..n);
                Ok(())
            }
            Err(e) if e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::Interrupted => {
                Ok(())
            }
            Err(e) => Err(e),
        }
    }
}

fn relay(stream: UnixStream) -> io::Result<()> {
    let socket = stream.as_raw_fd();
    let mut up = Pipe {
        from: 0,
        to: socket,
        buf: Vec::new(),
        eof: false,
    };
    let mut down = Pipe {
        from: socket,
        to: 1,
        buf: Vec::new(),
        eof: false,
    };
    // Either side closing ends the relay, once what the helper sent is out.
    while !up.eof && !down.done() {
        let mut fds = [
            pollfd(up.from, up.wants_read(), false),
            pollfd(socket, down.wants_read(), !up.buf.is_empty()),
            pollfd(down.to, false, !down.buf.is_empty()),
        ];
        let rc = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, -1) };
        if rc < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == ErrorKind::Interrupted {
                continue;
            }
            return Err(error);
        }
        let ready = |fd: &libc::pollfd, events: libc::c_short| fd.revents & events != 0;
        let hangup = libc::POLLHUP | libc::POLLERR;
        if ready(&fds[0], libc::POLLIN | hangup) && up.wants_read() {
            up.read()?;
        }
        if ready(&fds[1], libc::POLLIN | hangup) && down.wants_read() {
            down.read()?;
        }
        if ready(&fds[1], libc::POLLOUT) && !up.buf.is_empty() {
            up.write()?;
        }
        if ready(&fds[2], libc::POLLOUT | hangup) && !down.buf.is_empty() {
            // The app went away: nobody reads the rest.
            if down.write().is_err() {
                return Ok(());
            }
        }
    }
    // Hand the helper what the app sent before closing, so a TERMINATE in
    // the last read is not lost.
    while !up.buf.is_empty() {
        let mut fds = [pollfd(socket, false, true)];
        if unsafe { libc::poll(fds.as_mut_ptr(), 1, 2000) } <= 0 || up.write().is_err() {
            break;
        }
    }
    let mut stdout = io::stdout();
    let _ = stdout.flush();
    Ok(())
}

fn pollfd(fd: RawFd, read: bool, write: bool) -> libc::pollfd {
    let mut events = 0;
    if read {
        events |= libc::POLLIN;
    }
    if write {
        events |= libc::POLLOUT;
    }
    libc::pollfd {
        // A negative fd is skipped by poll.
        fd: if events == 0 { -1 } else { fd },
        events,
        revents: 0,
    }
}

fn fd_read(fd: RawFd, buf: &mut [u8]) -> io::Result<usize> {
    let mut file = std::mem::ManuallyDrop::new(unsafe {
        <std::fs::File as std::os::fd::FromRawFd>::from_raw_fd(fd)
    });
    file.read(buf)
}

fn fd_write(fd: RawFd, buf: &[u8]) -> io::Result<usize> {
    let mut file = std::mem::ManuallyDrop::new(unsafe {
        <std::fs::File as std::os::fd::FromRawFd>::from_raw_fd(fd)
    });
    file.write(buf)
}
