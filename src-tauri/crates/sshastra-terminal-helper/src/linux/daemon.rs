//! The detached helper: the shell on a PTY, the socket, and one
//! single-threaded `poll(2)` loop over the PTY master, the listening socket,
//! the connections and a self-pipe for signals.

use std::ffi::CString;
use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind, Read, Write};
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use sshastra_terminal_helper::protocol::{Decoder, HelperFrame, Size};
use sshastra_terminal_helper::session::{ConnId, Effect, Session};

use super::sys;

/// A connection must say `HELLO` within this long.
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
/// After `TERMINATE`/`SIGTERM`, how long the shell has to exit after its
/// hangup before it is killed.
const KILL_AFTER: Duration = Duration::from_secs(5);
/// How long a closing connection may take to receive what is queued on it.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
/// After the shell ends, how long an attached client may take to receive
/// the rest of the output and `EXIT`.
const EXIT_LINGER: Duration = Duration::from_secs(10);
/// The most input waiting for the PTY before the helper stops reading
/// client sockets.
const MAX_PENDING_INPUT: usize = 64 * 1024;
/// How much encoded output may wait in a connection's write buffer.
const MAX_QUEUED_OUTPUT: usize = 256 * 1024;

pub struct Setup {
    pub size: Size,
    pub ring: usize,
    pub watch: Duration,
    pub home: PathBuf,
    pub shell: PathBuf,
    pub socket: PathBuf,
    pub exit_file: PathBuf,
}

/// The daemon's whole life; returns its exit status.
pub fn run(setup: Setup, status: OwnedFd) -> i32 {
    let mut status = fs::File::from(status);
    match Daemon::start(setup) {
        Ok(daemon) => {
            let _ = writeln!(status, "ready {}", daemon.shell);
            drop(status);
            daemon.serve()
        }
        Err(reason) => {
            let _ = writeln!(status, "error {reason}");
            1
        }
    }
}

struct Conn {
    id: ConnId,
    stream: UnixStream,
    decoder: Decoder,
    out: Vec<u8>,
    accepted: Instant,
    helloed: bool,
    /// Set once the connection is to close: when its queue is empty or at
    /// this deadline, whichever comes first.
    closing: Option<Instant>,
    /// The queue went out and the write side is shut: waiting for the client
    /// to close, reading and dropping what it still sends (an acknowledgement
    /// left unread would make closing reset the connection, which can lose
    /// the last frames on the client's side).
    shut: bool,
}

struct Daemon {
    setup: Setup,
    session: Session,
    signals: OwnedFd,
    listener: UnixListener,
    /// The socket's device and inode, to tell whether it is still ours.
    socket_id: (u64, u64),
    /// `None` once the shell has ended.
    master: Option<OwnedFd>,
    /// The PTY read end gave EOF or EIO: every slave is closed.
    master_eof: bool,
    shell: libc::pid_t,
    input: Vec<u8>,
    conns: Vec<Conn>,
    next_conn: ConnId,
    /// When to kill the shell that was asked to hang up.
    kill_at: Option<Instant>,
    exited_at: Option<Instant>,
    next_watch: Instant,
}

impl Daemon {
    fn start(setup: Setup) -> Result<Daemon, String> {
        sys::null_stdio().map_err(|e| format!("/dev/null: {e}"))?;
        let signals = sys::signal_pipe(&[libc::SIGCHLD, libc::SIGTERM])
            .map_err(|e| format!("signals: {e}"))?;

        let listener = UnixListener::bind(&setup.socket)
            .map_err(|e| format!("cannot listen on {}: {e}", setup.socket.display()))?;
        let cleanup = |reason: String| {
            let _ = fs::remove_file(&setup.socket);
            reason
        };
        fs::set_permissions(&setup.socket, fs::Permissions::from_mode(0o600))
            .map_err(|e| cleanup(format!("socket permissions: {e}")))?;
        let meta = fs::symlink_metadata(&setup.socket).map_err(|e| cleanup(e.to_string()))?;
        listener
            .set_nonblocking(true)
            .map_err(|e| cleanup(e.to_string()))?;

        let (master, slave) =
            sys::openpty(setup.size).map_err(|e| cleanup(format!("openpty: {e}")))?;
        let shell = spawn_shell(&setup.shell, &setup.home, &slave).map_err(cleanup)?;
        drop(slave);
        unsafe { libc::chdir(c"/".as_ptr()) };

        Ok(Daemon {
            session: Session::new(setup.ring, shell as u32, sys::now_ms()),
            next_watch: Instant::now() + setup.watch,
            setup,
            signals,
            listener,
            socket_id: (meta.dev(), meta.ino()),
            master: Some(master),
            master_eof: false,
            shell,
            input: Vec::new(),
            conns: Vec::new(),
            next_conn: 1,
            kill_at: None,
            exited_at: None,
        })
    }

    fn serve(mut self) -> i32 {
        let mut fds: Vec<libc::pollfd> = Vec::new();
        let mut polled: Vec<ConnId> = Vec::new();
        loop {
            if self.done() {
                break;
            }
            fds.clear();
            let pollfd = |fd: RawFd, events: libc::c_short| libc::pollfd {
                fd,
                events,
                revents: 0,
            };
            fds.push(pollfd(self.signals.as_raw_fd(), libc::POLLIN));
            fds.push(pollfd(self.listener.as_raw_fd(), libc::POLLIN));
            let master_events = match &self.master {
                Some(_) => {
                    let mut events = 0;
                    if !self.master_eof && self.session.pty_read_limit() > 0 {
                        events |= libc::POLLIN;
                    }
                    if !self.input.is_empty() {
                        events |= libc::POLLOUT;
                    }
                    events
                }
                None => 0,
            };
            let master_fd = self.master.as_ref().map_or(-1, |m| m.as_raw_fd());
            fds.push(pollfd(
                if master_events != 0 { master_fd } else { -1 },
                master_events,
            ));
            polled.clear();
            for conn in &self.conns {
                polled.push(conn.id);
                let mut events = 0;
                if conn.shut || (conn.closing.is_none() && self.input.len() < MAX_PENDING_INPUT) {
                    events |= libc::POLLIN;
                }
                if !conn.out.is_empty() {
                    events |= libc::POLLOUT;
                }
                fds.push(pollfd(conn.stream.as_raw_fd(), events));
            }

            let timeout = self.poll_timeout();
            let rc = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout) };
            if rc < 0 {
                if io::Error::last_os_error().kind() == ErrorKind::Interrupted {
                    continue;
                }
                self.terminate();
                break;
            }

            let ready = |i: usize, mask: libc::c_short| fds[i].revents & mask != 0;
            let error_mask = libc::POLLERR | libc::POLLHUP | libc::POLLNVAL;
            if ready(0, libc::POLLIN) {
                self.on_signals();
            }
            if ready(1, libc::POLLIN) {
                self.accept();
            }
            if ready(2, libc::POLLOUT | error_mask) && !self.input.is_empty() {
                self.write_pty();
            }
            if ready(2, libc::POLLIN | error_mask) {
                self.read_pty();
            }
            // By the ids polled: `accept` above may have added connections.
            let polled: Vec<(ConnId, bool, bool)> = polled
                .iter()
                .enumerate()
                .map(|(i, &id)| {
                    let readable = ready(3 + i, libc::POLLIN | error_mask);
                    (id, readable, ready(3 + i, libc::POLLOUT))
                })
                .collect();
            for (id, readable, writable) in polled {
                let closing = self.conns.iter().any(|c| c.id == id && c.closing.is_some());
                if readable && closing {
                    // The peer hung up on a connection we were closing anyway.
                    self.drop_conn(id);
                    continue;
                }
                if readable {
                    self.read_conn(id);
                }
                if writable {
                    self.flush(id);
                }
            }
            self.pull_output();
            self.tick();
        }
        self.finish();
        0
    }

    /// The shell has ended and everything owed to clients went out, or the
    /// linger time is over.
    fn done(&self) -> bool {
        let Some(exited_at) = self.exited_at else {
            return false;
        };
        let flushed = self
            .conns
            .iter()
            .all(|c| c.out.is_empty() || self.session.attached() != Some(c.id));
        (self.session.finished() && flushed) || exited_at.elapsed() >= EXIT_LINGER
    }

    fn poll_timeout(&self) -> libc::c_int {
        let now = Instant::now();
        let mut earliest = self.next_watch;
        if let Some(t) = self.kill_at {
            earliest = earliest.min(t);
        }
        if let Some(t) = self.exited_at {
            earliest = earliest.min(t + EXIT_LINGER);
        }
        for conn in &self.conns {
            let deadline = match conn.closing {
                Some(deadline) => deadline,
                None if !conn.helloed => conn.accepted + HELLO_TIMEOUT,
                None => continue,
            };
            earliest = earliest.min(deadline);
        }
        let wait = earliest.saturating_duration_since(now);
        // Round up so a deadline has passed when poll returns; clamp to avoid negative c_int wrap.
        libc::c_int::try_from(wait.as_millis())
            .unwrap_or(libc::c_int::MAX)
            .saturating_add(1)
    }

    fn on_signals(&mut self) {
        let mut buf = [0u8; 64];
        loop {
            let n =
                unsafe { libc::read(self.signals.as_raw_fd(), buf.as_mut_ptr().cast(), buf.len()) };
            if n <= 0 {
                break;
            }
            if buf[..n as usize].contains(&(libc::SIGTERM as u8)) {
                self.terminate();
            }
        }
        self.reap();
    }

    /// Notices the shell's end, takes the rest of its output, and records the
    /// exit code.
    fn reap(&mut self) {
        if self.exited_at.is_some() {
            return;
        }
        let Some(code) = sys::try_wait(self.shell) else {
            return;
        };
        if let Some(master) = self.master.take() {
            // What the shell wrote last, ignoring flow control, bounded so a background
            // grandchild keeping the PTY slave open (e.g. `yes & exit`) cannot hang `reap()`.
            const MAX_REAP_DRAIN: usize = 2 * 1024 * 1024;
            let mut file = fs::File::from(master);
            let mut buf = [0u8; 16 * 1024];
            let mut drained = 0usize;
            while drained < MAX_REAP_DRAIN {
                match file.read(&mut buf) {
                    Ok(n @ 1..) => {
                        self.session.pty_output(&buf[..n]);
                        drained += n;
                    }
                    _ => break,
                }
            }
        }
        self.input.clear();
        self.kill_at = None;
        self.exited_at = Some(Instant::now());
        self.session.exited(code);
        let _ = write_exit_file(&self.setup.exit_file, code);
    }

    /// Hangs up the shell as closing its terminal would, and kills it if it
    /// is still there [`KILL_AFTER`] later.
    fn terminate(&mut self) {
        if self.exited_at.is_some() || self.kill_at.is_some() {
            return;
        }
        self.signal_shell(libc::SIGHUP);
        self.kill_at = Some(Instant::now() + KILL_AFTER);
    }

    fn signal_shell(&self, signal: libc::c_int) {
        if let Some(group) = self
            .master
            .as_ref()
            .and_then(|m| sys::foreground_group(m.as_raw_fd()))
        {
            if group != self.shell {
                sys::kill(-group, signal);
            }
        }
        sys::kill(-self.shell, signal);
    }

    fn accept(&mut self) {
        loop {
            let stream = match self.listener.accept() {
                Ok((stream, _)) => stream,
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(_) => return,
            };
            if sys::peer_uid(stream.as_raw_fd()) != Some(unsafe { libc::getuid() }) {
                continue;
            }
            if stream.set_nonblocking(true).is_err() {
                continue;
            }
            self.conns.push(Conn {
                id: self.next_conn,
                stream,
                decoder: Decoder::new(),
                out: Vec::new(),
                accepted: Instant::now(),
                helloed: false,
                closing: None,
                shut: false,
            });
            self.next_conn += 1;
        }
    }

    fn read_pty(&mut self) {
        let Some(master) = &self.master else { return };
        let limit = self.session.pty_read_limit().min(16 * 1024);
        if limit == 0 {
            return;
        }
        let mut buf = [0u8; 16 * 1024];
        let n = unsafe { libc::read(master.as_raw_fd(), buf.as_mut_ptr().cast(), limit) };
        match n {
            1.. => self.session.pty_output(&buf[..n as usize]),
            0 => self.master_eof = true,
            _ => {
                let error = io::Error::last_os_error();
                if !matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) {
                    // EIO: the shell and everything else on the PTY closed it.
                    self.master_eof = true;
                }
            }
        }
        if self.master_eof {
            self.reap();
        }
    }

    fn write_pty(&mut self) {
        let Some(master) = &self.master else { return };
        let n = unsafe {
            libc::write(
                master.as_raw_fd(),
                self.input.as_ptr().cast(),
                self.input.len(),
            )
        };
        if n > 0 {
            self.input.drain(..n as usize);
        } else if n < 0 {
            let error = io::Error::last_os_error();
            if !matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) {
                self.input.clear();
            }
        }
    }

    fn read_conn(&mut self, id: ConnId) {
        let Some(conn) = self.conns.iter_mut().find(|c| c.id == id) else {
            return;
        };
        let mut buf = [0u8; 64 * 1024];
        if conn.closing.is_some() {
            if conn.shut {
                match conn.stream.read(&mut buf) {
                    Ok(0) => self.drop_conn(id),
                    Ok(_) => {}
                    Err(e)
                        if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => {}
                    Err(_) => self.drop_conn(id),
                }
            }
            return;
        }
        match conn.stream.read(&mut buf) {
            Ok(0) => return self.drop_conn(id),
            Ok(n) => conn.decoder.push(&buf[..n]),
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => return,
            Err(_) => return self.drop_conn(id),
        }
        let mut effects = Vec::new();
        while let Some(conn) = self
            .conns
            .iter_mut()
            .find(|c| c.id == id && c.closing.is_none())
        {
            match conn.decoder.next_client() {
                Ok(Some(frame)) => {
                    conn.helloed = true;
                    self.session.received(id, frame, &mut effects);
                }
                Ok(None) => break,
                Err(error) => self.session.refused(id, error, &mut effects),
            }
            self.apply(std::mem::take(&mut effects));
        }
    }

    fn apply(&mut self, effects: Vec<Effect>) {
        for effect in effects {
            match effect {
                Effect::Send(id, frame) => {
                    if let Some(conn) = self.conns.iter_mut().find(|c| c.id == id) {
                        frame.encode(&mut conn.out);
                        self.flush(id);
                    }
                }
                Effect::Close(id) => {
                    if let Some(conn) = self.conns.iter_mut().find(|c| c.id == id) {
                        conn.closing = Some(Instant::now() + CLOSE_TIMEOUT);
                    }
                    self.flush(id);
                }
                Effect::Input(bytes) => {
                    if self.master.is_some() {
                        self.input.extend_from_slice(&bytes);
                        self.write_pty();
                    }
                }
                Effect::Resize(size) => {
                    if let Some(master) = &self.master {
                        sys::set_size(master.as_raw_fd(), size);
                    }
                }
                Effect::Terminate => self.terminate(),
            }
        }
    }

    /// Writes what the socket takes; a closing connection whose queue is
    /// empty shuts its write side and waits for the client to close (or its
    /// deadline).
    fn flush(&mut self, id: ConnId) {
        let Some(conn) = self.conns.iter_mut().find(|c| c.id == id) else {
            return;
        };
        while !conn.out.is_empty() {
            match conn.stream.write(&conn.out) {
                Ok(0) => return self.drop_conn(id),
                Ok(n) => {
                    conn.out.drain(..n);
                }
                Err(e) if e.kind() == ErrorKind::Interrupted => {}
                Err(e) if e.kind() == ErrorKind::WouldBlock => return,
                Err(_) => return self.drop_conn(id),
            }
        }
        if conn.closing.is_some() && !conn.shut {
            let _ = conn.stream.shutdown(std::net::Shutdown::Write);
            conn.shut = true;
        }
    }

    /// Queues output (and finally `EXIT`) for the attached client.
    fn pull_output(&mut self) {
        let Some(id) = self.session.attached() else {
            return;
        };
        let Some(conn) = self.conns.iter_mut().find(|c| c.id == id) else {
            return;
        };
        let mut exit_sent = false;
        while conn.out.len() < MAX_QUEUED_OUTPUT {
            let Some(frame) = self.session.next_frame(id) else {
                break;
            };
            exit_sent = matches!(frame, HelperFrame::Exit(_));
            frame.encode(&mut conn.out);
        }
        if exit_sent {
            conn.closing = Some(Instant::now() + CLOSE_TIMEOUT);
        }
        self.flush(id);
    }

    fn drop_conn(&mut self, id: ConnId) {
        self.conns.retain(|c| c.id != id);
        self.session.disconnected(id);
    }

    /// Deadlines: silent connections, closing ones, the kill after a
    /// hangup, and the socket watch.
    fn tick(&mut self) {
        let now = Instant::now();
        let expired: Vec<ConnId> = self
            .conns
            .iter()
            .filter(|c| match c.closing {
                Some(deadline) => now >= deadline,
                None => !c.helloed && now >= c.accepted + HELLO_TIMEOUT,
            })
            .map(|c| c.id)
            .collect();
        for id in expired {
            self.drop_conn(id);
        }
        if self.kill_at.is_some_and(|at| now >= at) {
            self.signal_shell(libc::SIGKILL);
            self.kill_at = None;
        }
        if now >= self.next_watch {
            self.next_watch = now + self.setup.watch;
            if !self.socket_is_ours() {
                self.terminate();
            }
        }
        // A SIGCHLD can arrive between reading the signal pipe and polling
        // again only as another byte on the pipe, but reaping here as well
        // costs one syscall and covers an EOF seen without one.
        if self.master_eof {
            self.reap();
        }
    }

    fn socket_is_ours(&self) -> bool {
        fs::symlink_metadata(&self.setup.socket).is_ok_and(|m| (m.dev(), m.ino()) == self.socket_id)
    }

    fn finish(mut self) {
        // Anything still queued gets one last chance.
        let ids: Vec<ConnId> = self.conns.iter().map(|c| c.id).collect();
        for id in ids {
            self.flush(id);
        }
        if self.exited_at.is_none() {
            self.signal_shell(libc::SIGKILL);
        }
        if self.socket_is_ours() {
            let _ = fs::remove_file(&self.setup.socket);
        }
    }
}

fn write_exit_file(path: &Path, code: i32) -> io::Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    write!(file, "{code}")
}

/// Starts the login shell on the PTY's slave side, in its own session with
/// the PTY as its controlling terminal. Fails if it cannot be executed.
fn spawn_shell(shell: &Path, home: &Path, slave: &OwnedFd) -> Result<libc::pid_t, String> {
    let shown = shell.display();
    let name = shell.file_name().map_or(b"sh".as_slice(), |n| n.as_bytes());
    let cstring = |bytes: &[u8]| CString::new(bytes).map_err(|_| format!("{shown}: NUL in path"));
    let program = cstring(shell.as_os_str().as_bytes())?;
    let argv0 = cstring(&[b"-", name].concat())?;
    let home = cstring(home.as_os_str().as_bytes())?;
    let mut env: Vec<CString> = std::env::vars_os()
        .filter(|(key, _)| key != "SSH_TTY" && key != "TERM")
        .filter_map(|(key, value)| {
            CString::new([key.as_bytes(), b"=", value.as_bytes()].concat()).ok()
        })
        .collect();
    env.push(CString::from(c"TERM=xterm-256color"));
    let argv = [argv0.as_ptr(), std::ptr::null()];
    let mut envp: Vec<*const libc::c_char> = env.iter().map(|v| v.as_ptr()).collect();
    envp.push(std::ptr::null());

    let (error_read, error_write) = sys::pipe().map_err(|e| format!("pipe: {e}"))?;
    let pid = sys::fork().map_err(|e| format!("fork: {e}"))?;
    if pid == 0 {
        // Only async-signal-safe calls from here: everything was prepared above.
        unsafe {
            libc::setsid();
            libc::ioctl(slave.as_raw_fd(), libc::TIOCSCTTY, 0);
            for fd in 0..3 {
                libc::dup2(slave.as_raw_fd(), fd);
            }
            sys::reset_signals();
            if libc::chdir(home.as_ptr()) != 0 {
                libc::chdir(c"/".as_ptr());
            }
            libc::execve(program.as_ptr(), argv.as_ptr(), envp.as_ptr());
            let errno = *libc::__errno_location();
            libc::write(error_write.as_raw_fd(), (&errno as *const i32).cast(), 4);
            libc::_exit(127);
        }
    }
    drop(error_write);
    let mut errno = [0u8; 4];
    let mut file = fs::File::from(error_read);
    if file.read_exact(&mut errno).is_ok() {
        unsafe { libc::waitpid(pid, std::ptr::null_mut(), 0) };
        let error = io::Error::from_raw_os_error(i32::from_ne_bytes(errno));
        return Err(format!("cannot run {shown}: {error}"));
    }
    Ok(pid)
}
