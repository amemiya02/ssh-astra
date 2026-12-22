//! X11 forwarding: programs in a Host's shell reach this computer's X server
//! with its own cookie only by showing the fake one given to that shell, and
//! a Host without it gets no X11 channel through. The server is one in this
//! process, whose handler opens `x11` channels at will, and in Docker an
//! OpenSSH one. The X server is a listener that records what it is sent.

mod support;

use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::keys::decode_secret_key;
use russh::{server, Channel, ChannelId, ChannelOpenFailure};
use sshastra_core::hosts::{Host, HostAuth, HostId};
use sshastra_core::known_hosts::KnownHosts;
use sshastra_core::ssh::{
    BoxFuture, Connection, ConnectionManager, HostKeyDecision, HostKeyPrompt, LocalX11,
    PasswordPrompt, Prompter, RemoteShell, RemoteTerminal, RemoteTerminalOptions, Secret,
    X11Problem,
};
use sshastra_core::terminal::{Terminal, TerminalEvent, TerminalSize};
use support::Service;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;

const WAIT: Duration = Duration::from_secs(30);
const SIZE: TerminalSize = TerminalSize { cols: 80, rows: 24 };
const REAL_COOKIE: [u8; 16] = *b"the real cookie!";

async fn within<T>(what: &str, future: impl std::future::Future<Output = T>) -> T {
    let result = tokio::time::timeout(WAIT, future).await;
    result.unwrap_or_else(|_| panic!("timed out: {what}"))
}

// --- The X11 protocol, as far as these tests speak it ----------------------

/// A little-endian client's first message with `cookie`.
fn setup_message(cookie: &[u8; 16]) -> Vec<u8> {
    let mut message = b"l\0\x0b\0\0\0\x12\0\x10\0\0\0MIT-MAGIC-COOKIE-1\0\0".to_vec();
    message.extend(cookie);
    message
}

/// The reason in an X server's refusal.
fn refusal(reply: &[u8]) -> String {
    assert_eq!(reply[0], 0, "a refusal: {reply:?}");
    assert_eq!(reply.len() % 4, 0);
    String::from_utf8(reply[8..8 + usize::from(reply[1])].to_vec()).unwrap()
}

/// This computer's X server, and the Xauthority file with its cookie.
struct XServer {
    listener: TcpListener,
    dir: tempfile::TempDir,
}

impl XServer {
    async fn start() -> Self {
        // A display number is a port above 6000; the system's own choice
        // may be below (on Windows).
        static NEXT: AtomicU16 = AtomicU16::new(0);
        let first = 20_000 + (std::process::id() % 100) as u16 * 100;
        let listener = loop {
            let port = first + NEXT.fetch_add(1, Ordering::Relaxed);
            if let Ok(listener) = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await {
                break listener;
            }
        };
        let dir = tempfile::tempdir().unwrap();
        // One entry for any machine and display: family, address, number,
        // method and cookie, each with its length.
        let mut entry = b"\xff\xff\0\0\0\0\0\x12MIT-MAGIC-COOKIE-1\0\x10".to_vec();
        entry.extend(REAL_COOKIE);
        std::fs::write(dir.path().join("Xauthority"), entry).unwrap();
        Self { listener, dir }
    }

    fn port(&self) -> u16 {
        self.listener.local_addr().unwrap().port()
    }

    fn authority(&self) -> PathBuf {
        self.dir.path().join("Xauthority")
    }

    fn local(&self) -> LocalX11 {
        LocalX11::new(&display(self.port()), Some(self.authority()))
    }

    /// The next program to connect and send something. Looking whether the
    /// X server answers connects too, without a word.
    async fn program(&self) -> (TcpStream, Vec<u8>) {
        within("a program at the X server", async {
            loop {
                let (mut stream, _) = self.listener.accept().await.unwrap();
                let mut message = vec![0; setup_message(&REAL_COOKIE).len()];
                if stream.read_exact(&mut message).await.is_ok() {
                    return (stream, message);
                }
            }
        })
        .await
    }

    /// Asserts nothing more than such a look has come.
    async fn assert_untouched(&self) {
        let more = tokio::time::timeout(Duration::from_millis(200), self.program_unbounded());
        assert!(more.await.is_err(), "a program reached the X server");
    }

    async fn program_unbounded(&self) {
        loop {
            let (mut stream, _) = self.listener.accept().await.unwrap();
            if stream.read_u8().await.is_ok() {
                return;
            }
        }
    }
}

/// `DISPLAY` for an X server on this loopback port, screen 1.
fn display(port: u16) -> String {
    format!("127.0.0.1:{}.1", port.checked_sub(6000).unwrap())
}

// --- The SSH server in this process ----------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
struct X11Request {
    single_connection: bool,
    protocol: String,
    cookie: String,
    screen: u32,
}

impl X11Request {
    fn cookie(&self) -> [u8; 16] {
        let digits = self.cookie.as_bytes();
        assert_eq!(digits.len(), 32, "{}", self.cookie);
        std::array::from_fn(|i| {
            let byte = std::str::from_utf8(&digits[i * 2..i * 2 + 2]).unwrap();
            u8::from_str_radix(byte, 16).unwrap()
        })
    }
}

/// What the server was asked, and its way to open channels.
#[derive(Default)]
struct Seen {
    requests: Mutex<Vec<X11Request>>,
    session: Mutex<Option<server::Handle>>,
    /// The shells opened, and the channels closed by the client.
    shells: Mutex<Vec<ChannelId>>,
    closed: Mutex<Vec<ChannelId>>,
}

impl Seen {
    fn requests(&self) -> Vec<X11Request> {
        self.requests.lock().unwrap().clone()
    }

    async fn open_x11(&self) -> Result<Channel<server::Msg>, russh::Error> {
        let session = self.session.lock().unwrap().clone().unwrap();
        within(
            "the answer to an x11 channel",
            session.channel_open_x11("127.0.0.1", 40000),
        )
        .await
    }

    /// Runs an X11 program that sends `message`.
    async fn program(&self, message: &[u8]) -> russh::ChannelStream<server::Msg> {
        let mut stream = self.open_x11().await.unwrap().into_stream();
        stream.write_all(message).await.unwrap();
        stream
    }

    /// The X server's whole answer to a program that sends `message`.
    async fn answer(&self, message: &[u8]) -> Vec<u8> {
        let mut program = self.program(message).await;
        let mut answer = Vec::new();
        within("the end of the answer", program.read_to_end(&mut answer))
            .await
            .unwrap();
        answer
    }

    async fn assert_no_x11(&self) {
        match self.open_x11().await {
            Err(russh::Error::ChannelOpenFailure(reason)) => {
                assert_eq!(reason, ChannelOpenFailure::AdministrativelyProhibited);
            }
            other => panic!("the channel was not refused: {:?}", other.map(|_| ())),
        }
    }
}

/// Lets anyone in. Its shells echo what they read, and `exit` ends them.
struct Server {
    seen: Arc<Seen>,
    accepts_x11: bool,
}

impl server::Handler for Server {
    type Error = russh::Error;

    async fn auth_none(&mut self, _: &str) -> Result<server::Auth, Self::Error> {
        Ok(server::Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<server::Msg>,
        reply: server::ChannelOpenHandle,
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        self.seen.shells.lock().unwrap().push(channel.id());
        *self.seen.session.lock().unwrap() = Some(session.handle());
        reply.accept().await;
        Ok(())
    }

    async fn channel_close(
        &mut self,
        channel: ChannelId,
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        self.seen.closed.lock().unwrap().push(channel);
        Ok(())
    }

    async fn x11_request(
        &mut self,
        channel: ChannelId,
        single_connection: bool,
        protocol: &str,
        cookie: &str,
        screen: u32,
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        self.seen.requests.lock().unwrap().push(X11Request {
            single_connection,
            protocol: protocol.into(),
            cookie: cookie.into(),
            screen,
        });
        match self.accepts_x11 {
            true => session.channel_success(channel),
            false => session.channel_failure(channel),
        }
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _: &str,
        _: u32,
        _: u32,
        _: u32,
        _: u32,
        _: &[(russh::Pty, u32)],
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        if data.starts_with(b"exit") {
            session.exit_status_request(channel, 0)?;
            session.eof(channel)?;
            return session.close(channel);
        }
        // An X11 channel's data arrives here too; only shells echo.
        if data.starts_with(b"echo") {
            session.data(channel, data.to_vec())?;
        }
        Ok(())
    }
}

struct Trusting;

impl Prompter for Trusting {
    fn confirm_host_key(&self, _: HostKeyPrompt) -> BoxFuture<'_, HostKeyDecision> {
        Box::pin(async { HostKeyDecision::TrustForRun })
    }

    fn password(&self, _: PasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        Box::pin(async { Some(Secret::new(support::PASSWORD)) })
    }
}

fn host(address: &str, port: u16, user: &str, forward_x11: bool) -> Host {
    let mut host: Host = serde_json::from_value(serde_json::json!({
        "id": "x11", "name": "x11", "address": address, "port": port, "user": user,
        "auth": { "type": "password" }, "jumpHost": null, "groupId": null, "forwards": [],
    }))
    .unwrap();
    assert!(!host.forward_x11, "off unless the user turns it on");
    host.id = HostId::from("x11".to_owned());
    host.auth = HostAuth::Password;
    host.forward_x11 = forward_x11;
    host
}

/// A Connection to a server that `accepts_x11`, for a Host with X11
/// forwarding on or not.
async fn connect(
    local: LocalX11,
    forward_x11: bool,
    accepts_x11: bool,
) -> (Arc<Connection>, Arc<Seen>) {
    let window_size = server::Config::default().window_size;
    connect_with_window(local, forward_x11, accepts_x11, window_size).await
}

/// As [`connect`], to a server that takes `window_size` bytes on a channel
/// before it gives room for more; with 0 it never takes any.
async fn connect_with_window(
    local: LocalX11,
    forward_x11: bool,
    accepts_x11: bool,
    window_size: u32,
) -> (Arc<Connection>, Arc<Seen>) {
    let socket = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = socket.local_addr().unwrap().port();
    let seen = Arc::new(Seen::default());
    let server = Server {
        seen: Arc::clone(&seen),
        accepts_x11,
    };
    tokio::spawn(async move {
        let (stream, _) = socket.accept().await.unwrap();
        let key = decode_secret_key(include_str!("sshd/ssh_host_ed25519_key"), None).unwrap();
        let config = server::Config {
            keys: vec![key],
            window_size,
            ..Default::default()
        };
        let session = server::run_stream(Arc::new(config), stream, server);
        let _ = session.await.unwrap().await;
    });
    let dir = tempfile::tempdir().unwrap();
    let manager = ConnectionManager::new(KnownHosts::new(dir.path().join("known_hosts")))
        .with_home_dir(dir.path())
        .with_local_x11(local);
    let host = host("127.0.0.1", port, "tester", forward_x11);
    let connection = manager.connect(&host, Arc::new(Trusting));
    (within("connecting", connection).await.unwrap(), seen)
}

async fn open_shell(
    connection: &Arc<Connection>,
) -> (RemoteShell, mpsc::UnboundedReceiver<TerminalEvent>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let shell = connection.open_shell(SIZE, move |event| {
        let _ = tx.send(event);
    });
    (within("opening a shell", shell).await.unwrap(), rx)
}

/// Opens a Terminal and returns the X11 problems it reports before its
/// shell answers what is typed.
async fn terminal_problems(connection: &Arc<Connection>) -> (RemoteTerminal, Vec<X11Problem>) {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let connect = {
        let connection = Arc::clone(connection);
        move || {
            let connection = Arc::clone(&connection);
            async move { Ok(connection) }
        }
    };
    let options = RemoteTerminalOptions::default();
    let mut terminal = within(
        "opening the Terminal",
        RemoteTerminal::open_with(connect, options, SIZE, move |event| {
            let _ = tx.send(event);
        }),
    )
    .await
    .unwrap();
    terminal.write(b"echo works\n").unwrap();
    let mut problems = Vec::new();
    loop {
        match within("the shell's answer", rx.recv()).await.unwrap() {
            TerminalEvent::X11Unavailable(problem) => problems.push(problem),
            TerminalEvent::Output(output) => {
                assert!(String::from_utf8_lossy(&output).contains("works"));
                return (terminal, problems);
            }
            _ => {}
        }
    }
}

#[tokio::test]
async fn a_program_with_the_fake_cookie_reaches_the_x_server_with_the_real_one() {
    let x = XServer::start().await;
    let (connection, seen) = connect(x.local(), true, true).await;
    let _shell = open_shell(&connection).await;

    let [request] = &seen.requests()[..] else {
        panic!("one request: {:?}", seen.requests());
    };
    assert!(!request.single_connection);
    assert_eq!(request.protocol, "MIT-MAGIC-COOKIE-1");
    assert_eq!(request.screen, 1);
    assert_ne!(request.cookie(), REAL_COOKIE);

    let mut program = seen.program(&setup_message(&request.cookie())).await;
    let (mut screen, message) = x.program().await;
    assert_eq!(message, setup_message(&REAL_COOKIE));

    // From there on bytes pass both ways as they are, also more than fits
    // in one window.
    let drawing: Vec<u8> = (0..3_000_000_u32).map(|n| (n % 251) as u8).collect();
    let sent = drawing.clone();
    let writing = tokio::spawn(async move {
        program.write_all(&sent).await.unwrap();
        program
    });
    let mut received = vec![0; drawing.len()];
    within("the drawing", screen.read_exact(&mut received))
        .await
        .unwrap();
    assert!(received == drawing);
    let mut program = writing.await.unwrap();
    screen.write_all(b"events").await.unwrap();
    let mut events = [0; 6];
    within("the events", program.read_exact(&mut events))
        .await
        .unwrap();
    assert_eq!(&events, b"events");

    // The program ending ends its connection to the X server.
    drop(program);
    let mut rest = Vec::new();
    within("the end of the program", screen.read_to_end(&mut rest))
        .await
        .unwrap();
    assert!(rest.is_empty());
}

#[tokio::test]
async fn a_program_without_the_fake_cookie_never_reaches_the_x_server() {
    let x = XServer::start().await;
    let (connection, seen) = connect(x.local(), true, true).await;
    let _shell = open_shell(&connection).await;
    let fake = seen.requests()[0].cookie();

    let mut near = fake;
    near[15] ^= 1;
    let mut other_method = setup_message(&fake);
    other_method[12] = b'X';
    let mut no_cookie = setup_message(&fake)[..12].to_vec();
    no_cookie[6..10].fill(0);
    for message in [
        setup_message(&near),
        setup_message(&REAL_COOKIE),
        setup_message(&[0; 16]),
        other_method,
        no_cookie,
    ] {
        let reason = refusal(&seen.answer(&message).await);
        assert!(reason.contains("cookie is wrong"), "{reason}");
    }
    // Something else than X11 gets no answer at all.
    assert_eq!(seen.answer(b"GET / HTTP/1.1\r\n\r\n").await, b"");
    x.assert_untouched().await;
}

#[tokio::test]
async fn a_host_with_x11_forwarding_off_asks_for_nothing_and_refuses_x11_channels() {
    let x = XServer::start().await;
    let (connection, seen) = connect(x.local(), false, true).await;
    let _shell = open_shell(&connection).await;
    assert!(seen.requests().is_empty());
    seen.assert_no_x11().await;
    x.assert_untouched().await;
}

#[tokio::test]
async fn a_server_that_refused_x11_forwarding_gets_no_x11_channel_through() {
    let x = XServer::start().await;
    let (connection, seen) = connect(x.local(), true, false).await;
    let (_terminal, problems) = terminal_problems(&connection).await;
    assert_eq!(problems, [X11Problem::Refused]);
    seen.assert_no_x11().await;
}

#[tokio::test]
async fn forwarding_ends_with_the_shell_that_asked_for_it() {
    let x = XServer::start().await;
    let (connection, seen) = connect(x.local(), true, true).await;
    let (mut first, mut first_events) = open_shell(&connection).await;
    let (mut second, _second_events) = open_shell(&connection).await;
    let [of_first, of_second] = &seen.requests()[..] else {
        panic!("two requests: {:?}", seen.requests());
    };
    assert_ne!(of_first.cookie, of_second.cookie);
    let mut kept = seen.program(&setup_message(&of_first.cookie())).await;
    let (mut screen, _) = x.program().await;

    // The first shell exits on the Host; its cookie is worth nothing now.
    first.write(b"exit\n").unwrap();
    within("the shell's end", async {
        while first_events.recv().await.is_some() {}
    })
    .await;
    drop(first);
    let refused = seen.answer(&setup_message(&of_first.cookie())).await;
    assert!(refusal(&refused).contains("cookie is wrong"));

    // What was open stays, and so does the other shell's forwarding.
    screen.write_all(b"still here").await.unwrap();
    let mut read = [0; 10];
    within("the kept program", kept.read_exact(&mut read))
        .await
        .unwrap();
    assert_eq!(&read, b"still here");
    let _program = seen.program(&setup_message(&of_second.cookie())).await;
    assert_eq!(x.program().await.1, setup_message(&REAL_COOKIE));

    // Without a shell left, not even a channel opens.
    second.close().unwrap();
    within("the last grant's end", async {
        while seen.open_x11().await.is_ok() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    seen.assert_no_x11().await;
}

/// A server that never takes the answer to its X11 program, but goes on
/// sending, must not hold back the rest of the Connection.
#[tokio::test]
async fn a_server_that_takes_no_answer_does_not_hold_back_the_connection() {
    let x = XServer::start().await;
    let (connection, seen) = connect_with_window(x.local(), true, true, 0).await;
    let _shell = open_shell(&connection).await;
    let mut wrong = seen.program(&setup_message(&[0; 16])).await;
    let mut right = seen
        .program(&setup_message(&seen.requests()[0].cookie()))
        .await;
    let (mut screen, _) = x.program().await;
    screen.write_all(b"an event nobody takes").await.unwrap();
    // More messages than a channel holds for a reader that is not reading.
    for program in [&mut wrong, &mut right] {
        for _ in 0..300 {
            program.write_all(b"x").await.unwrap();
        }
    }
    let mut drawn = [0; 300];
    within("the drawing", screen.read_exact(&mut drawn))
        .await
        .unwrap();
    let _another = open_shell(&connection).await;
}

/// The writer of a shell whose server takes no input waits for ever, and
/// with it whatever it holds.
#[tokio::test]
async fn closing_a_shell_that_takes_no_input_ends_its_forwarding() {
    let x = XServer::start().await;
    let (connection, seen) = connect_with_window(x.local(), true, true, 0).await;
    for close in [true, false] {
        let (mut shell, _events) = open_shell(&connection).await;
        shell.write(b"echo never taken\n").unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(seen.open_x11().await.is_ok());
        if close {
            shell.close().unwrap();
        } else {
            drop(shell);
        }
        seen.assert_no_x11().await;
    }
}

/// The programs still open go with the Connection, so its last shell must not
/// keep it once it is closed.
#[tokio::test]
async fn closing_the_last_shell_ends_its_programs_even_when_it_takes_no_input() {
    let x = XServer::start().await;
    let (connection, seen) = connect_with_window(x.local(), true, true, 0).await;
    let (mut shell, _events) = open_shell(&connection).await;
    let message = setup_message(&seen.requests()[0].cookie());
    let _program = seen.program(&message).await;
    let (mut screen, _) = x.program().await;
    shell.write(b"echo never taken\n").unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;

    drop(connection);
    shell.close().unwrap();
    let mut rest = Vec::new();
    within("the end of the program", screen.read_to_end(&mut rest))
        .await
        .unwrap();
    assert!(rest.is_empty());
}

/// Whichever way its writer learns that nobody uses it any more.
#[tokio::test]
async fn a_closed_shell_that_goes_on_talking_is_closed_on_the_server_too() {
    let (connection, seen) = connect_with_window(LocalX11::default(), false, true, 0).await;
    let _other = open_shell(&connection).await;
    let connect = {
        let connection = Arc::clone(&connection);
        move || {
            let connection = Arc::clone(&connection);
            async move { Ok(connection) }
        }
    };
    let options = RemoteTerminalOptions::default();
    let terminal = RemoteTerminal::open_with(connect, options, SIZE, |_| {});
    let mut terminal = within("opening the Terminal", terminal).await.unwrap();
    terminal.write(b"echo never taken\n").unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    terminal.close().unwrap();

    let shell = seen.shells.lock().unwrap()[1];
    let session = seen.session.lock().unwrap().clone().unwrap();
    within("the shell's close", async {
        while !seen.closed.lock().unwrap().contains(&shell) {
            let _ = session.data(shell, "still talking\r\n").await;
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
}

/// More than fits in one window, so it is still on its way when the X
/// server is gone.
#[tokio::test]
async fn a_program_gets_all_an_x_server_sent_before_it_ended() {
    let x = XServer::start().await;
    let (connection, seen) = connect(x.local(), true, true).await;
    let _shell = open_shell(&connection).await;
    let message = setup_message(&seen.requests()[0].cookie());
    let mut program = seen.program(&message).await;
    let (mut screen, _) = x.program().await;
    let picture: Vec<u8> = (0..5_000_000_u32).map(|n| (n % 251) as u8).collect();
    let sent = picture.clone();
    tokio::spawn(async move { screen.write_all(&sent).await.unwrap() });
    let mut received = Vec::new();
    within("the picture", program.read_to_end(&mut received))
        .await
        .unwrap();
    assert!(received == picture, "{} bytes", received.len());
}

#[tokio::test]
async fn without_a_running_x_server_the_terminal_opens_and_programs_are_told() {
    let x = XServer::start().await;
    let (port, authority) = (x.port(), x.authority());
    let XServer {
        listener,
        dir: _dir,
    } = x;
    drop(listener);
    let local = LocalX11::new(&display(port), Some(authority));
    let (connection, seen) = connect(local, true, true).await;

    let (_terminal, problems) = terminal_problems(&connection).await;
    let expected = X11Problem::NoServer {
        display: format!("127.0.0.1:{port}"),
    };
    assert_eq!(problems, [expected]);
    let message = setup_message(&seen.requests()[0].cookie());
    let reason = refusal(&seen.answer(&message).await);
    assert!(reason.contains("no X server running"), "{reason}");

    // One started later serves the shell already open.
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port))
        .await
        .unwrap();
    let _program = seen.program(&message).await;
    let (mut stream, _) = within("the program", listener.accept()).await.unwrap();
    let mut received = vec![0; message.len()];
    within("its message", stream.read_exact(&mut received))
        .await
        .unwrap();
    assert_eq!(received, setup_message(&REAL_COOKIE));
}

#[tokio::test]
async fn without_a_display_the_terminal_opens_and_the_server_is_not_asked() {
    let (connection, seen) = connect(LocalX11::default(), true, true).await;
    let (_terminal, problems) = terminal_problems(&connection).await;
    assert_eq!(problems, [X11Problem::NoDisplay]);
    assert!(seen.requests().is_empty());
    seen.assert_no_x11().await;
}

#[tokio::test]
async fn an_x_server_without_a_cookie_gets_no_authentication() {
    let x = XServer::start().await;
    let local = LocalX11::new(&display(x.port()), Some(x.dir.path().join("missing")));
    let (connection, seen) = connect(local, true, true).await;
    let _shell = open_shell(&connection).await;
    let _program = seen
        .program(&setup_message(&seen.requests()[0].cookie()))
        .await;
    let received = within("the program", async {
        loop {
            let (mut stream, _) = x.listener.accept().await.unwrap();
            let mut message = [0; 12];
            if stream.read_exact(&mut message).await.is_ok() {
                return message;
            }
        }
    })
    .await;
    assert_eq!(&received, b"l\0\x0b\0\0\0\0\0\0\0\0\0");
}

// --- OpenSSH in Docker -----------------------------------------------------

/// A shell on the Docker `ssh` service, for `user`, and what it says.
async fn docker_shell(
    local: LocalX11,
    user: &str,
) -> Option<(RemoteTerminal, mpsc::UnboundedReceiver<TerminalEvent>)> {
    let sshd = support::sshd(Service::Ssh)?;
    let dir = tempfile::tempdir().unwrap();
    let manager = ConnectionManager::new(KnownHosts::new(dir.path().join("known_hosts")))
        .with_home_dir(dir.path())
        .with_local_x11(local);
    let host = host(&sshd.host, sshd.port, user, true);
    let connection = manager.connect(&host, Arc::new(Trusting));
    let connection = within("connecting", connection).await.unwrap();
    let (tx, rx) = mpsc::unbounded_channel();
    let connect = move || {
        let connection = Arc::clone(&connection);
        async move { Ok(connection) }
    };
    let options = RemoteTerminalOptions::default();
    let terminal = RemoteTerminal::open_with(connect, options, SIZE, move |event| {
        let _ = tx.send(event);
    });
    let terminal = within("opening the Terminal", terminal).await.unwrap();
    Some((terminal, rx))
}

/// Reads until the shell's output has `marker`, returning the X11 problems.
async fn until(rx: &mut mpsc::UnboundedReceiver<TerminalEvent>, marker: &str) -> Vec<X11Problem> {
    let mut output = String::new();
    let mut problems = Vec::new();
    while !output.contains(marker) {
        match tokio::time::timeout(WAIT, rx.recv()).await {
            Ok(Some(TerminalEvent::Output(bytes))) => {
                output.push_str(&String::from_utf8_lossy(&bytes));
            }
            Ok(Some(TerminalEvent::X11Unavailable(problem))) => problems.push(problem),
            Ok(Some(_)) => {}
            Ok(None) | Err(_) => panic!("no {marker:?}; output so far: {output}"),
        }
    }
    problems
}

/// An X11 program in bash: it finds the X server and its cookie as any
/// program does, from `$DISPLAY` and `xauth`, and prints the answer.
const PROGRAM: &str = r#"
n=${DISPLAY##*:}; n=${n%%.*}
cookie=$(xauth list "$DISPLAY" | awk '{ print $3 }' | sed 's/../\\x&/g')
exec 3<>"/dev/tcp/127.0.0.1/$((6000 + n))"
printf 'l\0\13\0\0\0\22\0\20\0\0\0MIT-MAGIC-COOKIE-1\0\0' >&3; printf "$cookie" >&3
echo "answer: $(head -c 5 <&3)."
"#;

#[tokio::test(flavor = "multi_thread")]
async fn a_program_on_an_openssh_server_reaches_the_x_server() {
    let x = XServer::start().await;
    let Some((mut terminal, mut events)) = docker_shell(x.local(), support::USER).await else {
        return;
    };
    let line = PROGRAM.trim().replace('\n', "; ") + "\n";
    terminal.write(line.as_bytes()).unwrap();
    let (mut screen, message) = x.program().await;
    assert_eq!(message, setup_message(&REAL_COOKIE));
    screen.write_all(b"hello").await.unwrap();
    assert!(until(&mut events, "answer: hello.").await.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_openssh_server_that_forbids_x11_forwarding_still_gives_a_terminal() {
    let x = XServer::start().await;
    let Some((mut terminal, mut events)) = docker_shell(x.local(), support::NO_X11_USER).await
    else {
        return;
    };
    terminal
        .write(b"echo \"display-$((1+1))[$DISPLAY]\"\n")
        .unwrap();
    assert_eq!(
        until(&mut events, "display-2[]").await,
        [X11Problem::Refused]
    );
}
