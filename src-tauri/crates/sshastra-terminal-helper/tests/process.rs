//! The helper process on Linux: start, a real shell on a PTY, the socket,
//! and the ways a Durable Terminal ends. Each test runs the built binary with
//! the hidden `--dir` option, so nothing touches the real `~/.sshastra`.
#![cfg(target_os = "linux")]

use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use sshastra_terminal_helper::protocol::{
    ClientFrame, Decoder, Hello, HelperFrame, Mode, Size, Welcome, VERSION,
};

const ID: &str = "0123456789abcdef";
const BIN: &str = env!("CARGO_BIN_EXE_sshastra-terminal");
const WAIT: Duration = Duration::from_secs(15);

struct Helper {
    _home: Option<tempfile::TempDir>,
    dir: PathBuf,
    socket: PathBuf,
    shell: i32,
    helper: i32,
}

impl Helper {
    fn start(extra: &[&str]) -> Helper {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join(".sshastra");
        let mut helper =
            Self::try_start(&dir, extra).unwrap_or_else(|e| panic!("start failed: {e}"));
        helper._home = Some(home);
        helper
    }

    /// Runs `start` against `dir`; `Err` holds stderr.
    fn try_start(dir: &Path, extra: &[&str]) -> Result<Helper, String> {
        let output = Command::new(BIN)
            .args(["start", ID, "80", "24", "--dir"])
            .arg(dir)
            .args(extra)
            .output()
            .unwrap();
        if !output.status.success() {
            assert!(output.stdout.is_empty(), "stdout on failure");
            return Err(String::from_utf8_lossy(&output.stderr).into_owned());
        }
        let stdout = String::from_utf8(output.stdout).unwrap();
        let words: Vec<&str> = stdout.trim_end().split(' ').collect();
        let ["ready", socket, pid] = words[..] else {
            panic!("unexpected start output {stdout:?}");
        };
        let shell: i32 = pid.parse().unwrap();
        let helper = parent_of(shell);
        Ok(Helper {
            _home: None,
            dir: dir.to_owned(),
            socket: PathBuf::from(socket),
            shell,
            helper,
        })
    }

    fn attach(&self, from: u64) -> (Client, Welcome) {
        self.hello(Mode::Attach, from, Size { cols: 80, rows: 24 })
    }

    fn hello(&self, mode: Mode, from: u64, size: Size) -> (Client, Welcome) {
        let mut client = Client::connect(&self.socket);
        client.send(ClientFrame::Hello(Hello {
            version: VERSION,
            mode,
            from,
            size,
        }));
        match client.frame() {
            Some(HelperFrame::Welcome(welcome)) => (client, welcome),
            other => panic!("expected WELCOME, got {other:?}"),
        }
    }

    fn exit_file(&self) -> PathBuf {
        self.dir.join("run").join(format!("{ID}.exit"))
    }

    /// Waits until the helper process is gone and returns its `.exit` file.
    fn wait_ended(&self) -> String {
        wait_for(|| !alive(self.helper));
        assert!(!self.socket.exists(), "socket left behind");
        fs::read_to_string(self.exit_file()).unwrap()
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        unsafe {
            libc::kill(-self.shell, libc::SIGKILL);
            libc::kill(self.helper, libc::SIGKILL);
        }
    }
}

struct Client {
    stream: UnixStream,
    decoder: Decoder,
}

impl Client {
    fn connect(socket: &Path) -> Client {
        let stream = UnixStream::connect(socket).unwrap();
        stream.set_read_timeout(Some(WAIT)).unwrap();
        Client {
            stream,
            decoder: Decoder::new(),
        }
    }

    fn send(&mut self, frame: ClientFrame) {
        let mut bytes = Vec::new();
        frame.encode(&mut bytes);
        self.stream.write_all(&bytes).unwrap();
    }

    fn type_line(&mut self, line: &str) {
        self.send(ClientFrame::Input(format!("{line}\n").into_bytes()));
    }

    /// The next frame, acknowledging output as it arrives. `None` at EOF.
    fn frame(&mut self) -> Option<HelperFrame> {
        loop {
            if let Some(frame) = self.decoder.next_helper().unwrap() {
                if let HelperFrame::Output { offset, bytes } = &frame {
                    self.send(ClientFrame::Ack(offset + bytes.len() as u64));
                }
                return Some(frame);
            }
            let mut buf = [0u8; 65536];
            let n = self.stream.read(&mut buf).expect("read timed out");
            if n == 0 {
                return None;
            }
            self.decoder.push(&buf[..n]);
        }
    }

    /// Output from `expected` on, checking that offsets are contiguous, until
    /// it contains `marker`.
    fn output_until(&mut self, mut expected: u64, marker: &str) -> Vec<u8> {
        let mut text = Vec::new();
        while !contains(&text, marker) {
            match self.frame() {
                Some(HelperFrame::Output { offset, bytes }) => {
                    assert_eq!(offset, expected, "gap or overlap in output");
                    expected += bytes.len() as u64;
                    text.extend(bytes);
                }
                other => panic!(
                    "expected output with {marker:?}, got {other:?} after {:?}",
                    String::from_utf8_lossy(&text)
                ),
            }
        }
        text
    }

    /// Frames until `EXIT`, skipping output.
    fn exit_code(&mut self) -> i32 {
        loop {
            match self.frame() {
                Some(HelperFrame::Output { .. }) => {}
                Some(HelperFrame::Exit(code)) => return code,
                other => panic!("expected EXIT, got {other:?}"),
            }
        }
    }
}

fn contains(haystack: &[u8], needle: &str) -> bool {
    haystack
        .windows(needle.len())
        .any(|w| w == needle.as_bytes())
}

fn parent_of(pid: i32) -> i32 {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
    let after_name = &stat[stat.rfind(')').unwrap() + 2..];
    after_name.split(' ').nth(1).unwrap().parse().unwrap()
}

fn alive(pid: i32) -> bool {
    // A zombie still answers kill(0); look at its state instead.
    match fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => !stat[stat.rfind(')').unwrap() + 2..].starts_with('Z'),
        Err(_) => false,
    }
}

fn wait_for(mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + WAIT;
    while !done() {
        assert!(Instant::now() < deadline, "timed out");
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn mode(path: &Path) -> u32 {
    fs::symlink_metadata(path).unwrap().permissions().mode() & 0o7777
}

#[test]
fn start_returns_once_the_socket_listens_and_the_helper_is_detached() {
    let helper = Helper::start(&[]);
    assert_eq!(
        helper.socket,
        helper.dir.join("run").join(format!("{ID}.sock"))
    );
    assert!(helper.socket.is_absolute());
    assert_eq!(mode(&helper.dir), 0o700);
    assert_eq!(mode(&helper.dir.join("run")), 0o700);
    assert_eq!(mode(&helper.socket), 0o600);

    // Not a child of `start`, which has exited, and in a session of its own.
    assert_ne!(helper.helper, std::process::id() as i32);
    let our_session = unsafe { libc::getsid(0) };
    assert_ne!(unsafe { libc::getsid(helper.helper) }, our_session);
    // The shell leads its own session, with the PTY as its terminal.
    assert_eq!(unsafe { libc::getsid(helper.shell) }, helper.shell);

    let (_client, welcome) = helper.attach(0);
    assert_eq!(welcome.pid, helper.shell as u32);
    assert_eq!(welcome.start, 0);
    assert!(!welcome.attached_elsewhere);
}

#[test]
fn output_is_numbered_from_zero_and_a_reattach_replays_from_its_offset() {
    let helper = Helper::start(&[]);
    let (mut client, welcome) = helper.attach(0);
    assert_eq!(welcome.oldest, 0);
    client.type_line("echo numbered-$((6*7))");
    let first = client.output_until(welcome.start, "numbered-42");
    drop(client);

    let middle = first.len() as u64 / 2;
    let (mut client, welcome) = helper.attach(middle);
    assert_eq!(welcome.start, middle);
    assert!(welcome.next >= first.len() as u64);
    let replay = client.output_until(middle, "numbered-42");
    assert!(replay.starts_with(&first[middle as usize..]));
}

#[test]
fn a_detached_shell_keeps_running_and_the_ring_drops_its_oldest_output() {
    let helper = Helper::start(&["--ring", "4096"]);
    let (mut client, _) = helper.attach(0);
    client.type_line("sleep 0.5; seq 1 3000; echo seq-$((1+1))-done");
    drop(client);

    std::thread::sleep(Duration::from_secs(2));
    let (mut client, welcome) = helper.attach(0);
    assert!(welcome.oldest > 0, "nothing was overwritten: {welcome:?}");
    assert_eq!(welcome.start, welcome.oldest);
    assert_eq!(welcome.next - welcome.oldest, 4096);
    let tail = client.output_until(welcome.start, "seq-2-done");
    assert!(contains(&tail, "2999\r\n3000\r\n"));
}

#[test]
fn the_shell_sees_the_attach_size_and_every_resize() {
    let helper = Helper::start(&[]);
    let (mut client, welcome) = helper.hello(Mode::Attach, 0, Size { cols: 90, rows: 33 });
    client.type_line("echo size=$(stty size)");
    let mut offset = welcome.start;
    offset += client.output_until(offset, "size=33 90").len() as u64;

    client.send(ClientFrame::Resize(Size {
        cols: 132,
        rows: 50,
    }));
    client.type_line("echo size=$(stty size)");
    client.output_until(offset, "size=50 132");
}

#[test]
fn the_shells_exit_code_reaches_the_client_and_the_exit_file() {
    let helper = Helper::start(&[]);
    let (mut client, _) = helper.attach(0);
    client.type_line("exit 7");
    assert_eq!(client.exit_code(), 7);
    assert_eq!(client.frame(), None);
    assert_eq!(helper.wait_ended(), "7");
    assert_eq!(mode(&helper.exit_file()), 0o600);
}

#[test]
fn terminate_hangs_up_the_shell() {
    let helper = Helper::start(&[]);
    let (mut client, _) = helper.attach(0);
    client.send(ClientFrame::Terminate);
    assert_eq!(client.exit_code(), 128 + libc::SIGHUP);
    assert_eq!(helper.wait_ended(), "129");
}

#[test]
fn a_shell_that_ignores_the_hangup_is_killed_after_five_seconds() {
    let helper = Helper::start(&[]);
    let (mut client, welcome) = helper.attach(0);
    client.type_line("trap '' HUP; echo trapped-$((2+2))");
    client.output_until(welcome.start, "trapped-4");
    let asked = Instant::now();
    client.send(ClientFrame::Terminate);
    assert_eq!(client.exit_code(), 128 + libc::SIGKILL);
    assert!(asked.elapsed() >= Duration::from_secs(5));
    assert_eq!(helper.wait_ended(), "137");
}

#[test]
fn sigterm_ends_the_terminal_and_sighup_does_not() {
    let helper = Helper::start(&[]);
    unsafe { libc::kill(helper.helper, libc::SIGHUP) };
    std::thread::sleep(Duration::from_millis(300));
    let (client, _) = helper.attach(0);
    drop(client);

    unsafe { libc::kill(helper.helper, libc::SIGTERM) };
    assert_eq!(helper.wait_ended(), "129");
}

#[test]
fn removing_the_socket_ends_the_shell() {
    let helper = Helper::start(&["--watch-ms", "200"]);
    fs::remove_file(&helper.socket).unwrap();
    assert_eq!(helper.wait_ended(), "129");
    assert!(!alive(helper.shell));
}

#[test]
fn a_peek_reports_without_taking_over() {
    let helper = Helper::start(&[]);
    let (mut attached, _) = helper.attach(0);
    let (mut peek, welcome) = helper.hello(Mode::Peek, 0, Size { cols: 80, rows: 24 });
    assert!(welcome.attached_elsewhere);
    assert_eq!(peek.frame(), None);

    attached.type_line("echo still-$((3*3))");
    attached.output_until(0, "still-9");
}

#[test]
fn a_new_attach_takes_over_the_previous_client() {
    let helper = Helper::start(&[]);
    let (mut first, _) = helper.attach(0);
    let (_second, welcome) = helper.attach(0);
    assert!(welcome.attached_elsewhere);
    loop {
        match first.frame() {
            Some(HelperFrame::Output { .. }) => {}
            Some(HelperFrame::TakenOver) => break,
            other => panic!("expected TAKEN_OVER, got {other:?}"),
        }
    }
    assert_eq!(first.frame(), None);
}

#[test]
fn a_client_speaking_another_protocol_version_is_told_why_and_closed() {
    let helper = Helper::start(&[]);
    let mut client = Client::connect(&helper.socket);
    client.stream.write_all(&[1, 2, 0, 0, 0, 2, 0]).unwrap();
    match client.frame() {
        Some(HelperFrame::Error(reason)) => assert!(reason.contains("version 2"), "{reason}"),
        other => panic!("expected ERROR, got {other:?}"),
    }
    assert_eq!(client.frame(), None);
}

#[test]
fn existing_directories_are_made_private() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join(".sshastra");
    fs::create_dir_all(dir.join("run")).unwrap();
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
    fs::set_permissions(dir.join("run"), fs::Permissions::from_mode(0o777)).unwrap();

    let _helper = Helper::try_start(&dir, &[]).unwrap();
    assert_eq!(mode(&dir), 0o700);
    assert_eq!(mode(&dir.join("run")), 0o700);
}

#[test]
fn symlinked_directories_are_refused() {
    let home = tempfile::tempdir().unwrap();
    let elsewhere = home.path().join("elsewhere");
    fs::create_dir(&elsewhere).unwrap();
    let dir = home.path().join(".sshastra");
    std::os::unix::fs::symlink(&elsewhere, &dir).unwrap();
    let error = Helper::try_start(&dir, &[])
        .err()
        .expect("started through a symlink");
    assert!(error.contains("symlink"), "{error}");

    let dir = home.path().join("real");
    fs::create_dir(&dir).unwrap();
    std::os::unix::fs::symlink(&elsewhere, dir.join("run")).unwrap();
    let error = Helper::try_start(&dir, &[])
        .err()
        .expect("started through a symlink");
    assert!(error.contains("symlink"), "{error}");
    assert!(fs::read_dir(&elsewhere).unwrap().next().is_none());
}

#[test]
fn a_directory_owned_by_someone_else_is_refused() {
    if unsafe { libc::geteuid() } != 0 {
        eprintln!("skipped: needs root to give a directory to another user");
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join(".sshastra");
    fs::create_dir(&dir).unwrap();
    std::os::unix::fs::chown(&dir, Some(65534), Some(65534)).unwrap();
    let error = Helper::try_start(&dir, &[])
        .err()
        .expect("started in another user's directory");
    assert!(error.contains("belongs to another user"), "{error}");
    assert_eq!(fs::metadata(&dir).unwrap().uid(), 65534);
}

#[test]
fn a_malformed_id_or_size_is_refused() {
    let home = tempfile::tempdir().unwrap();
    for args in [
        ["start", "0123456789ABCDEF", "80", "24"],
        ["start", "0123", "80", "24"],
        ["start", "../../../../etc/x", "80", "24"],
        ["start", ID, "0", "24"],
        ["start", ID, "80", "huge"],
    ] {
        let output = Command::new(BIN)
            .args(args)
            .arg("--dir")
            .arg(home.path().join(".sshastra"))
            .output()
            .unwrap();
        assert!(!output.status.success(), "{args:?} was accepted");
        assert!(!output.stderr.is_empty());
    }
    assert!(!home.path().join(".sshastra").exists());
}

/// `attach <id>` relays its stdin and stdout to the socket unchanged, for
/// Hosts that refuse `direct-streamlocal` channels.
#[test]
fn attach_relays_frames_between_its_stdio_and_the_socket() {
    use std::process::Stdio;

    let helper = Helper::start(&[]);
    let mut relay = Command::new(BIN)
        .args(["attach", ID, "--dir"])
        .arg(&helper.dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = relay.stdin.take().unwrap();
    let mut stdout = relay.stdout.take().unwrap();
    let send = |stdin: &mut std::process::ChildStdin, frame: ClientFrame| {
        let mut bytes = Vec::new();
        frame.encode(&mut bytes);
        stdin.write_all(&bytes).unwrap();
    };
    send(
        &mut stdin,
        ClientFrame::Hello(Hello {
            version: VERSION,
            mode: Mode::Attach,
            from: 0,
            size: Size { cols: 80, rows: 24 },
        }),
    );
    send(
        &mut stdin,
        ClientFrame::Input(b"echo relayed-$((6*7))\n".to_vec()),
    );

    let mut decoder = Decoder::new();
    let mut welcome = None;
    let mut text = Vec::new();
    while !contains(&text, "relayed-42") {
        let mut buf = [0u8; 65536];
        let n = stdout.read(&mut buf).unwrap();
        assert!(n > 0, "relay ended early");
        decoder.push(&buf[..n]);
        while let Some(frame) = decoder.next_helper().unwrap() {
            match frame {
                HelperFrame::Welcome(w) => welcome = Some(w),
                HelperFrame::Output { bytes, .. } => text.extend(bytes),
                other => panic!("unexpected {other:?}"),
            }
        }
    }
    assert_eq!(welcome.unwrap().pid, helper.shell as u32);

    // Closing stdin detaches: the relay exits and the shell keeps running.
    drop(stdin);
    assert!(relay.wait().unwrap().success());
    assert!(alive(helper.shell));
    let (_client, welcome) = helper.attach(0);
    assert_eq!(welcome.pid, helper.shell as u32);
}

#[test]
fn attach_to_a_terminal_that_is_not_running_fails_with_a_reason() {
    let home = tempfile::tempdir().unwrap();
    let output = Command::new(BIN)
        .args(["attach", ID, "--dir"])
        .arg(home.path().join(".sshastra"))
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(!output.stderr.is_empty());
}

fn status(dir: &Path) -> String {
    let output = Command::new(BIN)
        .args(["status", ID, "--dir"])
        .arg(dir)
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    String::from_utf8(output.stdout).unwrap()
}

#[test]
fn status_tells_running_from_ended_and_cleans_up_after_an_ended_terminal() {
    let helper = Helper::start(&[]);
    assert_eq!(status(&helper.dir), "running\n");

    let (mut client, _) = helper.attach(0);
    client.type_line("exit 3");
    assert_eq!(client.exit_code(), 3);
    assert_eq!(helper.wait_ended(), "3");
    assert_eq!(status(&helper.dir), "exit 3\n");
    assert!(!helper.exit_file().exists(), "the exit file is read once");
    assert_eq!(status(&helper.dir), "ended\n");

    // A killed helper leaves a socket nobody listens on.
    let helper = Helper::start(&[]);
    unsafe { libc::kill(helper.helper, libc::SIGKILL) };
    wait_for(|| !alive(helper.helper));
    assert!(helper.socket.exists());
    assert_eq!(status(&helper.dir), "ended\n");
    assert!(!helper.socket.exists(), "the stale socket is removed");

    let nothing = tempfile::tempdir().unwrap();
    assert_eq!(status(&nothing.path().join(".sshastra")), "ended\n");
}
