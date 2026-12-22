//! This computer's X server: which one `DISPLAY` names, and reaching it.

use std::fmt;
use std::io;
use std::net::{IpAddr, Ipv6Addr};
use std::path::PathBuf;

use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;

/// An X server on TCP listens on this port plus its display number.
const FIRST_PORT: u32 = 6000;
/// Where an X server's Unix socket is, up to its display number.
const UNIX_SOCKET: &str = "/tmp/.X11-unix/X";

#[derive(Debug, Clone, PartialEq, Eq)]
enum Socket {
    /// The X server's own Unix socket.
    Unix(PathBuf),
    /// The Unix socket launchd listens on for XQuartz, named by its path in
    /// `DISPLAY`. Connecting to it starts XQuartz.
    Launchd(PathBuf),
    Tcp {
        host: String,
        port: u16,
    },
}

/// An X server and the screen to use on it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Display {
    socket: Socket,
    /// Which of the machine's displays: what an Xauthority entry names.
    pub(super) number: u32,
    pub(super) screen: u32,
}

/// A connection to an X server.
pub(super) struct Reached {
    pub(super) stream: Box<dyn Stream>,
    /// The X server's address, unless it was reached over a Unix socket.
    pub(super) address: Option<IpAddr>,
}

pub(super) trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<S: AsyncRead + AsyncWrite + Unpin + Send> Stream for S {}

impl Display {
    /// Reads a `DISPLAY` value: `[host]:display[.screen]`, or the path of
    /// the socket launchd made for XQuartz, which ends the same way. Without
    /// a host it is this computer's own X server, on its Unix socket or,
    /// without `unix_sockets` (Windows), on its loopback port.
    pub(super) fn parse(text: &str, unix_sockets: bool) -> Option<Self> {
        let (host, rest) = text.rsplit_once(':')?;
        let (number, screen) = match rest.split_once('.') {
            Some((number, screen)) => (digits(number)?, digits(screen)?),
            None => (digits(rest)?, 0),
        };
        let tcp = |host: &str| {
            Some(Socket::Tcp {
                host: host.to_owned(),
                port: u16::try_from(FIRST_PORT.checked_add(number)?).ok()?,
            })
        };
        let socket = match host {
            "" | "unix" if unix_sockets => Socket::Unix(format!("{UNIX_SOCKET}{number}").into()),
            // sshd and X servers on Windows listen on 127.0.0.1; a name
            // that may resolve to ::1 first only adds a wait.
            "" | "unix" | "localhost" => tcp("127.0.0.1")?,
            path if path.starts_with('/') => {
                if !unix_sockets {
                    return None;
                }
                Socket::Launchd(format!("{path}:{number}").into())
            }
            host => {
                let bare = host.strip_prefix('[').and_then(|h| h.strip_suffix(']'));
                let host = bare.unwrap_or(host);
                // `host::0` is DECnet; other colons are an IPv6 address.
                let address = host.contains(':') || bare.is_some();
                if (address && host.parse::<Ipv6Addr>().is_err()) || host.contains('/') {
                    return None;
                }
                tcp(host)?
            }
        };
        Some(Self {
            socket,
            number,
            screen,
        })
    }

    pub(super) async fn connect(&self) -> io::Result<Reached> {
        match &self.socket {
            #[cfg(unix)]
            Socket::Unix(path) => Ok(Reached {
                stream: Box::new(connect_unix(path).await?),
                address: None,
            }),
            #[cfg(unix)]
            Socket::Launchd(path) => Ok(Reached {
                stream: Box::new(tokio::net::UnixStream::connect(path).await?),
                address: None,
            }),
            #[cfg(not(unix))]
            Socket::Unix(_) | Socket::Launchd(_) => Err(io::ErrorKind::Unsupported.into()),
            Socket::Tcp { host, port } => {
                let stream = TcpStream::connect((host.as_str(), *port)).await?;
                let _ = stream.set_nodelay(true);
                let address = Some(stream.peer_addr()?.ip().to_canonical());
                Ok(Reached {
                    stream: Box::new(stream),
                    address,
                })
            }
        }
    }

    /// Whether an X server answers here now. Never starts XQuartz: its
    /// socket being there is enough, as the first program starts it.
    pub(super) async fn answers(&self) -> bool {
        match &self.socket {
            Socket::Launchd(path) => tokio::fs::try_exists(path).await.unwrap_or(false),
            Socket::Unix(_) | Socket::Tcp { .. } => self.connect().await.is_ok(),
        }
    }
}

/// Linux X servers also listen on the abstract socket of the same name, some
/// only there (without a `/tmp/.X11-unix` they can write to). That one counts
/// only when no X server has the file, and when it is the user's or root's:
/// any local user may take a free abstract name, and would be sent the cookie.
#[cfg(unix)]
async fn connect_unix(path: &std::path::Path) -> io::Result<tokio::net::UnixStream> {
    let connected = tokio::net::UnixStream::connect(path).await;
    #[cfg(target_os = "linux")]
    if let Err(io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused) =
        connected.as_ref().map_err(io::Error::kind)
    {
        let mut name = std::ffi::OsString::from("\0");
        name.push(path);
        let stream = tokio::net::UnixStream::connect(name).await?;
        let user = rustix::process::geteuid().as_raw();
        if !may_serve(stream.peer_cred()?.uid(), user) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        return Ok(stream);
    }
    connected
}

/// Whether an X server run by `owner` on an abstract socket is one for `user`.
#[cfg(target_os = "linux")]
fn may_serve(owner: u32, user: u32) -> bool {
    owner == 0 || owner == user
}

/// Where the X server is expected, for the user.
impl fmt::Display for Display {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.socket {
            Socket::Unix(path) | Socket::Launchd(path) => write!(f, "{}", path.display()),
            Socket::Tcp { host, port } if host.contains(':') => write!(f, "[{host}]:{port}"),
            Socket::Tcp { host, port } => write!(f, "{host}:{port}"),
        }
    }
}

/// A number written with digits only (`parse` would also take a sign).
fn digits(text: &str) -> Option<u32> {
    if !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tcp(host: &str, port: u16) -> Socket {
        Socket::Tcp {
            host: host.into(),
            port,
        }
    }

    #[test]
    fn a_display_without_a_host_is_the_local_unix_socket() {
        for (text, number, screen) in [(":0", 0, 0), (":10.2", 10, 2), ("unix:1", 1, 0)] {
            assert_eq!(
                Display::parse(text, true),
                Some(Display {
                    socket: Socket::Unix(format!("/tmp/.X11-unix/X{number}").into()),
                    number,
                    screen,
                }),
                "{text}"
            );
        }
    }

    #[test]
    fn without_unix_sockets_the_local_display_is_on_loopback() {
        for (text, port) in [(":0", 6000), (":0.0", 6000), ("unix:3", 6003)] {
            let display = Display::parse(text, false).unwrap();
            assert_eq!(display.socket, tcp("127.0.0.1", port), "{text}");
        }
    }

    #[test]
    fn a_display_with_a_host_is_on_tcp() {
        for (text, host, port) in [
            ("localhost:10.0", "127.0.0.1", 6010),
            ("127.0.0.1:0.0", "127.0.0.1", 6000),
            ("desk.example.net:1", "desk.example.net", 6001),
            ("[::1]:0", "::1", 6000),
            ("::1:0", "::1", 6000),
            ("fe80::2:5.1", "fe80::2", 6005),
            ("x:59535", "x", u16::MAX),
        ] {
            for unix_sockets in [true, false] {
                let display = Display::parse(text, unix_sockets).unwrap();
                assert_eq!(display.socket, tcp(host, port), "{text}");
            }
        }
        assert_eq!(Display::parse("fe80::2:5.1", true).unwrap().screen, 1);
    }

    #[test]
    fn xquartz_names_the_socket_launchd_made() {
        let path = "/private/tmp/com.apple.launchd.a1B2/org.xquartz";
        for text in [format!("{path}:0"), format!("{path}:0.0")] {
            let display = Display::parse(&text, true).unwrap();
            assert_eq!(
                display.socket,
                Socket::Launchd(format!("{path}:0").into()),
                "the socket's name ends in the display number"
            );
            assert_eq!(display.number, 0);
            assert_eq!(Display::parse(&text, false), None);
        }
    }

    #[test]
    fn anything_else_names_no_display() {
        for text in [
            "",
            "0",
            ":",
            ":x",
            ":-1",
            ":+1",
            ":0.",
            ":.0",
            ":0.x",
            ":0.0.0",
            ":0 ",
            "host::0",
            "[::1:0",
            "[host]:0",
            "host/unix:0",
            "x:59536",
            "x:4294967296",
        ] {
            assert_eq!(Display::parse(text, true), None, "{text:?}");
        }
        assert_eq!(Display::parse(":59536", false), None);
    }

    #[test]
    fn says_where_the_x_server_is_expected() {
        for (text, shown) in [
            (":0", "/tmp/.X11-unix/X0"),
            ("localhost:0", "127.0.0.1:6000"),
            ("[::1]:1", "[::1]:6001"),
        ] {
            assert_eq!(Display::parse(text, true).unwrap().to_string(), shown);
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn another_users_abstract_socket_is_no_x_server() {
        assert!(may_serve(1000, 1000) && may_serve(0, 1000));
        assert!(!may_serve(1001, 1000) && !may_serve(1000, 0));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn finds_an_x_server_that_listens_on_its_abstract_socket_only() {
        use std::os::linux::net::SocketAddrExt;
        use std::os::unix::net::{SocketAddr, UnixListener};

        let number = 1_000_000 + std::process::id();
        let display = Display::parse(&format!(":{number}"), true).unwrap();
        assert!(!display.answers().await);
        let name = SocketAddr::from_abstract_name(format!("{UNIX_SOCKET}{number}")).unwrap();
        let _server = UnixListener::bind_addr(&name).unwrap();
        assert!(display.answers().await);
        assert!(display.connect().await.unwrap().address.is_none());
    }
}
