//! X11 forwarding (RFC 4254 §6.3): graphical programs started in a remote
//! Terminal show their windows on this computer's X server.
//!
//! It is trusted forwarding, as OpenSSH's `ForwardX11Trusted yes`: a program
//! on the Host that gets through may do whatever a local X11 program may,
//! reading the keyboard and other windows included. So only a Host that has
//! it on asks for it, for each shell, and the server is given a random fake
//! cookie for that shell instead of this computer's own. Each `x11` channel
//! the server opens must begin with the fake cookie of a shell that is still
//! open; only then is this computer's X server connected, with its real
//! cookie put in place of the fake one. The Host never sees the real one.

mod authority;
mod display;
mod setup;

use std::io;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::{ChannelOpenHandle, Msg};
use russh::{Channel, ChannelMsg, ChannelOpenFailure, ChannelReadHalf, ChannelWriteHalf};
use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::Semaphore;

use super::{shell, CONNECT_TIMEOUT};
use crate::util::{hex_lower, MutexExt};
use display::{Display, Reached};

const COOKIE_LENGTH: usize = 16;
/// How long opening a shell waits to see whether an X server answers. One
/// that runs answers at once; Windows takes seconds to say none does.
const PROBE_TIMEOUT: Duration = Duration::from_secs(1);
/// X11 connections forwarded at a time per Connection; X servers serve 256
/// programs unless told otherwise.
const MAX_CONNECTIONS: usize = 256;

/// How long the X server may take nothing of what a program sends. Until
/// then the program's Connection may be held back with it.
const STALL_TIMEOUT: Duration = Duration::from_secs(30);
/// What a program may send before the X server has answered; an X11 program
/// waits for that answer.
const MAX_EARLY_BYTES: usize = 64 * 1024;

const WRONG_COOKIE: &str = "SSH Astra refused this X11 connection: its cookie is wrong\n";
const NO_SERVER: &str =
    "SSH Astra found no X server running on the computer in front of the user\n";

/// This computer's X server and where its cookies are kept. The default has
/// neither.
#[derive(Debug, Clone, Default)]
pub struct LocalX11 {
    display: Option<Display>,
    authority: Option<PathBuf>,
}

impl LocalX11 {
    /// What this process's environment says, as for any X11 program:
    /// `DISPLAY` and `XAUTHORITY` (else `~/.Xauthority`). Without `DISPLAY`,
    /// Windows and macOS have one usual place for an X server; elsewhere
    /// there is none.
    pub fn system() -> Self {
        let set = |name| std::env::var_os(name).filter(|value| !value.is_empty());
        let usual = cfg!(any(windows, target_os = "macos")).then(|| ":0".to_owned());
        let display = match set("DISPLAY") {
            Some(display) => display.into_string().ok(),
            None => usual,
        };
        let authority = set("XAUTHORITY").map(PathBuf::from).or_else(|| {
            let home = set("HOME").or_else(|| set("USERPROFILE"))?;
            Some(PathBuf::from(home).join(".Xauthority"))
        });
        Self::new(display.as_deref().unwrap_or_default(), authority)
    }

    /// The X server `display` names, as `DISPLAY` would, with its cookies in
    /// the Xauthority file `authority`.
    pub fn new(display: &str, authority: Option<PathBuf>) -> Self {
        Self {
            display: Display::parse(display, cfg!(unix)),
            authority,
        }
    }
}

/// Why X11 programs in a new shell cannot show their windows although its
/// Host has X11 forwarding on. The shell opens all the same.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "reason", rename_all = "camelCase")]
pub enum X11Problem {
    /// The server refused: its configuration forbids X11 forwarding, or it
    /// has no `xauth` program.
    Refused,
    /// Nothing says where this computer's X server is.
    NoDisplay,
    /// No X server answers at `display`. The server was asked anyway, so
    /// programs work once one runs there.
    NoServer { display: String },
}

/// What a shell got from [`X11Forwarding::request`].
#[derive(Default)]
pub(super) struct ShellX11 {
    /// Held for as long as the shell is open.
    pub(super) grant: Option<Grant>,
    pub(super) problem: Option<X11Problem>,
}

/// A random cookie the server was given for one shell. Never logged.
#[derive(Clone, Copy)]
struct FakeCookie([u8; COOKIE_LENGTH]);

impl FakeCookie {
    /// Takes the same time wherever the two differ.
    fn same(&self, other: &Self) -> bool {
        let pairs = self.0.iter().zip(&other.0);
        pairs.fold(0, |difference, (a, b)| difference | (a ^ b)) == 0
    }
}

type Cookies = Arc<Mutex<Vec<Arc<FakeCookie>>>>;

/// Lets the programs of one shell through until it, or any clone of it, is
/// dropped: both ends of a shell hold one, and whichever goes first ends it.
/// Connections already forwarded go on (RFC 4254 §6.3.1).
#[derive(Clone)]
pub(super) struct Grant {
    cookie: Arc<FakeCookie>,
    granted: Cookies,
}

impl Drop for Grant {
    fn drop(&mut self) {
        let mut granted = self.granted.lock_or_recover();
        granted.retain(|cookie| !Arc::ptr_eq(cookie, &self.cookie));
    }
}

/// X11 forwarding on one Connection whose Host has it on. An `x11` channel
/// does not say which shell it is for, so its shells share this.
pub(super) struct X11Forwarding {
    local: LocalX11,
    /// The fake cookies of the open shells the server accepted it for.
    granted: Cookies,
    connections: Arc<Semaphore>,
}

impl X11Forwarding {
    pub(super) fn new(local: LocalX11) -> Self {
        Self {
            local,
            granted: Cookies::default(),
            connections: Arc::new(Semaphore::new(MAX_CONNECTIONS)),
        }
    }

    /// Asks the server to forward X11 for the shell about to start on
    /// `channel`. Without it the shell starts all the same.
    pub(super) async fn request(
        &self,
        channel: &mut Channel<Msg>,
    ) -> Result<ShellX11, russh::Error> {
        let Some(display) = &self.local.display else {
            return Ok(ShellX11 {
                grant: None,
                problem: Some(X11Problem::NoDisplay),
            });
        };
        let mut cookie = [0; COOKIE_LENGTH];
        getrandom::fill(&mut cookie).map_err(|error| std::io::Error::other(error.to_string()))?;
        channel
            .request_x11(
                true,
                false,
                setup::PROTOCOL,
                hex_lower(&cookie),
                display.screen,
            )
            .await?;
        let (accepted, answers) = tokio::join!(
            tokio::time::timeout(CONNECT_TIMEOUT, shell::request_accepted(channel)),
            tokio::time::timeout(PROBE_TIMEOUT, display.answers()),
        );
        // No answer in time is a refusal too.
        if !accepted.unwrap_or(Ok(false))? {
            log::info!("x11 step=request result=refused");
            return Ok(ShellX11 {
                grant: None,
                problem: Some(X11Problem::Refused),
            });
        }
        let cookie = Arc::new(FakeCookie(cookie));
        self.granted.lock_or_recover().push(Arc::clone(&cookie));
        Ok(ShellX11 {
            grant: Some(Grant {
                cookie,
                granted: Arc::clone(&self.granted),
            }),
            problem: (!answers.unwrap_or(false)).then(|| X11Problem::NoServer {
                display: display.to_string(),
            }),
        })
    }

    /// Takes an `x11` channel the server opens, if a shell that asked for
    /// X11 forwarding is open.
    pub(super) async fn open(&self, channel: Channel<Msg>, reply: ChannelOpenHandle) {
        if self.granted.lock_or_recover().is_empty() {
            return reply
                .reject(ChannelOpenFailure::AdministrativelyProhibited)
                .await;
        }
        let Ok(slot) = Arc::clone(&self.connections).try_acquire_owned() else {
            return reply.reject(ChannelOpenFailure::ResourceShortage).await;
        };
        let local = self.local.clone();
        let granted = Arc::clone(&self.granted);
        reply.accept().await;
        // The SSH event loop must stay free to deliver the channel's data.
        tokio::spawn(async move {
            let _slot = slot;
            forward(channel, &local, &granted).await;
        });
    }
}

/// Forwards one X11 connection once it has shown a fake cookie in `granted`.
async fn forward(channel: Channel<Msg>, local: &LocalX11, granted: &Cookies) {
    let (reader, writer) = channel.split();
    let mut requests = Requests {
        channel: reader,
        read: Vec::new(),
    };
    serve(&mut requests, &writer, local, granted).await;
    // Nothing waits for this channel's data any more, so the event loop is
    // free to send the close.
    drop(requests);
    let _ = writer.close().await;
}

async fn serve(
    requests: &mut Requests,
    replies: &ChannelWriteHalf<Msg>,
    local: &LocalX11,
    granted: &Cookies,
) {
    let checked = tokio::time::timeout(CONNECT_TIMEOUT, requests.check(granted)).await;
    let Ok(Some((order, header, known))) = checked else {
        return;
    };
    let reached = match (known, &local.display) {
        (true, Some(display)) => tokio::select! {
            reached = reach(display, local.authority.as_deref()) => reached,
            () = requests.overflow() => return,
        },
        _ => None,
    };
    let Some((server, cookie)) = reached else {
        // Not at a level the log keeps: anyone on the Host can cause it.
        log::debug!("x11 step=forward result=refused cookie={known}");
        let refuse = async {
            let reason = if known { NO_SERVER } else { WRONG_COOKIE };
            let _ = replies.data_bytes(setup::refusal(order, reason)).await;
            let _ = replies.eof().await;
        };
        // The server may never take it.
        let _ = tokio::time::timeout(CONNECT_TIMEOUT, async {
            tokio::select! {
                () = refuse => {}
                () = requests.discard() => {}
            }
        })
        .await;
        return;
    };
    let message = setup::with_cookie(order, &header, cookie.as_ref().map(|c| c.as_slice()));
    let (mut from_server, mut to_server) = tokio::io::split(server);
    let requests = async {
        write_all(&mut to_server, &zeroize::Zeroizing::new(message)).await?;
        requests.pass_to(&mut to_server).await
    };
    let answers = async {
        let mut buffer = vec![0; 32 * 1024];
        while let Ok(length @ 1..) = from_server.read(&mut buffer).await {
            if replies.data_bytes(buffer[..length].to_vec()).await.is_err() {
                return;
            }
        }
        let _ = replies.eof().await;
    };
    // Whichever ends first, the program or the X server is gone.
    tokio::select! {
        _ = requests => {}
        () = answers => {}
    }
}

/// What a program sends, from its channel. russh's event loop waits for the
/// reader of a channel once some messages are queued, holding back the whole
/// Connection, so whatever else a forwarded connection waits for, it goes on
/// reading here. That also ends it when the Connection does.
struct Requests {
    channel: ChannelReadHalf,
    /// Read from the channel and not used yet.
    read: Vec<u8>,
}

impl Requests {
    /// Reads a setup message: its byte order and header, and whether it
    /// shows a cookie in `granted`. `None` when it is none.
    async fn check(
        &mut self,
        granted: &Cookies,
    ) -> Option<(setup::ByteOrder, [u8; setup::HEADER_LENGTH], bool)> {
        let header = self.take().await?;
        let order = setup::byte_order(&header)?;
        if !setup::carries_a_cookie(order, &header) {
            return Some((order, header, false));
        }
        let rest: [u8; setup::REST_LENGTH] = self.take().await?;
        let known = setup::offered_cookie(&rest).is_some_and(|offered| {
            let granted = granted.lock_or_recover();
            let cookies = granted.iter();
            cookies.fold(false, |known, cookie| known | cookie.same(&offered))
        });
        Some((order, header, known))
    }

    async fn take<const LENGTH: usize>(&mut self) -> Option<[u8; LENGTH]> {
        while self.read.len() < LENGTH {
            match self.channel.wait().await? {
                ChannelMsg::Data { data } => self.read.extend_from_slice(&data),
                ChannelMsg::Eof | ChannelMsg::Close => return None,
                _ => {}
            }
        }
        let taken = *self.read.first_chunk()?;
        self.read.drain(..LENGTH);
        Some(taken)
    }

    /// Reads on while the X server is being reached. Ends when the program
    /// is gone, or has sent more than any does before it is answered.
    async fn overflow(&mut self) {
        while self.read.len() <= MAX_EARLY_BYTES {
            match self.channel.wait().await {
                Some(ChannelMsg::Data { data }) => self.read.extend_from_slice(&data),
                Some(ChannelMsg::Eof | ChannelMsg::Close) | None => return,
                Some(_) => {}
            }
        }
    }

    /// Reads on without using it, until the channel is closed.
    async fn discard(&mut self) {
        while !matches!(self.channel.wait().await, Some(ChannelMsg::Close) | None) {}
    }

    /// Passes everything on to the X server until the channel is closed.
    /// Fails when the X server takes nothing for [`STALL_TIMEOUT`].
    async fn pass_to(&mut self, server: &mut (impl AsyncWrite + Unpin)) -> io::Result<()> {
        write_all(server, &std::mem::take(&mut self.read)).await?;
        loop {
            match self.channel.wait().await {
                Some(ChannelMsg::Data { data }) => write_all(server, &data).await?,
                // The X server answers what it has and closes its end.
                Some(ChannelMsg::Eof) => server.shutdown().await?,
                Some(ChannelMsg::Close) | None => return Ok(()),
                Some(_) => {}
            }
        }
    }
}

/// Writes all of `data` to the X server, however long that takes while it
/// goes on taking some.
async fn write_all(server: &mut (impl AsyncWrite + Unpin), mut data: &[u8]) -> io::Result<()> {
    while !data.is_empty() {
        let written = tokio::time::timeout(STALL_TIMEOUT, server.write(data)).await??;
        if written == 0 {
            return Err(io::ErrorKind::WriteZero.into());
        }
        data = &data[written..];
    }
    Ok(())
}

/// This computer's X server and the cookie it wants.
async fn reach(
    display: &Display,
    authority: Option<&std::path::Path>,
) -> Option<(
    Box<dyn display::Stream>,
    Option<zeroize::Zeroizing<Vec<u8>>>,
)> {
    let connect = async {
        let Reached { stream, address } = display.connect().await.ok()?;
        let cookie = match authority {
            Some(path) => authority::cookie(path, display.number, address).await,
            None => None,
        };
        Some((stream, cookie))
    };
    tokio::time::timeout(CONNECT_TIMEOUT, connect)
        .await
        .ok()
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn granted(cookies: &Cookies, cookie: [u8; COOKIE_LENGTH]) -> Grant {
        let cookie = Arc::new(FakeCookie(cookie));
        cookies.lock_or_recover().push(Arc::clone(&cookie));
        Grant {
            cookie,
            granted: Arc::clone(cookies),
        }
    }

    #[test]
    fn cookies_are_the_same_only_when_every_bit_is() {
        let cookie = [0xa5; COOKIE_LENGTH];
        assert!(FakeCookie(cookie).same(&FakeCookie(cookie)));
        for bit in 0..COOKIE_LENGTH * 8 {
            let mut other = cookie;
            other[bit / 8] ^= 1 << (bit % 8);
            assert!(!FakeCookie(cookie).same(&FakeCookie(other)), "bit {bit}");
        }
    }

    #[test]
    fn closing_a_shell_ends_only_its_own_grant() {
        let cookies = Cookies::default();
        let first = granted(&cookies, [1; COOKIE_LENGTH]);
        let second = granted(&cookies, [1; COOKIE_LENGTH]);
        drop(first);
        let left = cookies.lock_or_recover().clone();
        assert_eq!(left.len(), 1);
        assert!(Arc::ptr_eq(&left[0], &second.cookie));
        drop(second);
        assert!(cookies.lock_or_recover().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn an_x_server_that_takes_nothing_for_long_is_given_up() {
        let (mut server, mut screen) = tokio::io::duplex(4);
        let reading = tokio::spawn(async move {
            // Slowly, but always some in time.
            for _ in 0..3 {
                tokio::time::sleep(STALL_TIMEOUT / 2).await;
                screen.read_exact(&mut [0; 4]).await.unwrap();
            }
            screen
        });
        write_all(&mut server, &[7; 16]).await.unwrap();
        let _screen = reading.await.unwrap();

        let error = write_all(&mut server, &[7; 1]).await.unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
    }

    #[test]
    fn a_problem_is_sent_with_its_reason() {
        let json = |problem: X11Problem| serde_json::to_value(problem).unwrap();
        assert_eq!(
            json(X11Problem::Refused),
            serde_json::json!({ "reason": "refused" })
        );
        assert_eq!(
            json(X11Problem::NoServer {
                display: "127.0.0.1:6000".into()
            }),
            serde_json::json!({ "reason": "noServer", "display": "127.0.0.1:6000" })
        );
    }
}
