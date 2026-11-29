//! `SftpMux`: several SFTP sessions over one SFTP server stream (an
//! elevated session's single `sftp-server`), against a fake server.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh_sftp::client::error::Error as SftpError;
use russh_sftp::client::RawSftpSession;
use sshastra_core::files::{FsError, SftpMux};
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
use tokio::sync::Notify;

const STAT: u8 = 17;
const STATUS: u8 = 101;
const NO_SUCH_FILE: u32 = 2;

fn string(out: &mut Vec<u8>, text: &[u8]) {
    out.extend_from_slice(&(text.len() as u32).to_be_bytes());
    out.extend_from_slice(text);
}

fn packet(body: Vec<u8>) -> Vec<u8> {
    let mut out = (body.len() as u32).to_be_bytes().to_vec();
    out.extend(body);
    out
}

/// A VERSION packet naming one extension, so a test can tell that the
/// cached copy reached a later session.
fn version() -> Vec<u8> {
    let mut body = vec![2];
    body.extend_from_slice(&3u32.to_be_bytes());
    string(&mut body, b"mark@test");
    string(&mut body, b"1");
    packet(body)
}

struct Fake {
    /// Request ids as the server saw them.
    ids: Mutex<Vec<u32>>,
    /// Released to answer a STAT of `/slow`.
    slow: Notify,
}

/// Answers every STAT with "no such file" whose message is the path asked
/// for, so each session sees whether it got its own reply. Ends at EOF.
async fn serve(mut server: DuplexStream, fake: Arc<Fake>) {
    loop {
        let mut length = [0; 4];
        if server.read_exact(&mut length).await.is_err() {
            return;
        }
        let mut body = vec![0; u32::from_be_bytes(length) as usize];
        server.read_exact(&mut body).await.unwrap();
        assert_ne!(body[0], 1, "INIT goes to the server once, before the mux");
        let id = u32::from_be_bytes(body[1..5].try_into().unwrap());
        fake.ids.lock().unwrap().push(id);
        assert_eq!(body[0], STAT);
        let path = body[9..].to_vec();
        if path == b"/slow" {
            fake.slow.notified().await;
        }
        let mut reply = vec![STATUS];
        reply.extend_from_slice(&id.to_be_bytes());
        reply.extend_from_slice(&NO_SUCH_FILE.to_be_bytes());
        string(&mut reply, &path);
        string(&mut reply, b"");
        server.write_all(&packet(reply)).await.unwrap();
    }
}

fn mux() -> (SftpMux, Arc<Fake>, tokio::task::JoinHandle<()>) {
    let (ours, theirs) = tokio::io::duplex(64 * 1024);
    let fake = Arc::new(Fake {
        ids: Mutex::new(Vec::new()),
        slow: Notify::new(),
    });
    let server = tokio::spawn(serve(theirs, Arc::clone(&fake)));
    (SftpMux::new(ours, version()), fake, server)
}

async fn session(mux: &SftpMux) -> RawSftpSession {
    let session = RawSftpSession::new(mux.open_stream().unwrap());
    session.set_timeout(5);
    let version = session.init().await.unwrap();
    assert_eq!(
        version.extensions.get("mark@test").map(String::as_str),
        Some("1")
    );
    session
}

async fn missing(session: &RawSftpSession, path: &str) -> String {
    match session.stat(path).await {
        Err(SftpError::Status(status)) => status.error_message,
        other => panic!("expected the fake's status, got {other:?}"),
    }
}

#[tokio::test]
async fn each_session_gets_its_own_replies() {
    let (mux, fake, _server) = mux();
    let (first, second) = (session(&mux).await, session(&mux).await);
    let (a, b) = tokio::join!(missing(&first, "/a"), missing(&second, "/b"));
    assert_eq!((a.as_str(), b.as_str()), ("/a", "/b"));
    assert_eq!(missing(&first, "/c").await, "/c");

    let ids = fake.ids.lock().unwrap().clone();
    let mut unique = ids.clone();
    unique.sort_unstable();
    unique.dedup();
    assert_eq!(
        unique.len(),
        ids.len(),
        "the server sees distinct ids: {ids:?}"
    );
}

#[tokio::test]
async fn a_dropped_session_loses_only_its_own_pending_replies() {
    let (mux, fake, _server) = mux();
    let gone = session(&mux).await;
    let pending = tokio::spawn(async move {
        let _ = gone.stat("/slow").await;
    });
    // Let the request reach the server, then drop the session that sent it.
    tokio::time::sleep(Duration::from_millis(50)).await;
    pending.abort();
    let _ = pending.await;

    let other = session(&mux).await;
    let asked = tokio::spawn(async move { missing(&other, "/b").await });
    tokio::time::sleep(Duration::from_millis(50)).await;
    fake.slow.notify_one();
    assert_eq!(asked.await.unwrap(), "/b");
}

#[tokio::test]
async fn a_server_that_ends_ends_every_session() {
    let (mux, _fake, server) = mux();
    let open = session(&mux).await;
    server.abort();
    let _ = server.await;
    assert!(open.stat("/a").await.is_err());
    tokio::time::timeout(Duration::from_secs(5), async {
        while mux.open_stream().is_ok() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the mux notices the server went away");
    assert!(matches!(mux.open_stream(), Err(FsError::NotConnected)));
}

#[tokio::test]
async fn the_server_stream_ends_once_the_mux_and_its_sessions_are_gone() {
    let (ours, mut theirs) = tokio::io::duplex(64 * 1024);
    let mux = SftpMux::new(ours, version());
    let open = RawSftpSession::new(mux.open_stream().unwrap());
    drop(mux);
    let mut byte = [0; 1];
    assert!(
        tokio::time::timeout(Duration::from_millis(200), theirs.read(&mut byte))
            .await
            .is_err(),
        "a session still holds the server"
    );
    drop(open);
    let read = tokio::time::timeout(Duration::from_secs(5), theirs.read(&mut byte))
        .await
        .expect("the server stream ends");
    assert_eq!(read.unwrap(), 0);
}
