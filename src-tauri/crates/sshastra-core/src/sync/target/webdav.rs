//! The WebDAV target: the sync file in a collection the user names by URL.
//! The revision is the file's strong ETag; a write sends `If-Match` (or
//! `If-None-Match: *` for a first write), so the server refuses it with 412
//! when another computer wrote meanwhile. Authentication is Basic; the
//! password comes from the caller (the app keeps it in the system keychain).

use std::error::Error as StdError;
use std::io;
use std::time::Duration;

use reqwest::header::{CONTENT_TYPE, ETAG, IF_MATCH, IF_NONE_MATCH};
use reqwest::{Client, Method, RequestBuilder, Response, StatusCode, Url};
use zeroize::Zeroizing;

use super::{Revision, SyncTarget, SyncTargetError, Versioned, SYNC_FILE_NAME};
use crate::ssh::BoxFuture;
use crate::sync::container::MAX_FILE_SIZE;

/// Every request gives up after this long.
const TIMEOUT: Duration = Duration::from_secs(30);
/// Servers such as Apache mark an ETag weak for the first second after a
/// change. A read that gets a weak one waits and asks again this often.
const WEAK_ETAG_TRIES: usize = 3;
const WEAK_ETAG_WAIT: Duration = Duration::from_millis(1100);

pub struct WebDavTarget {
    client: Client,
    /// The collection, with a trailing slash.
    collection: Url,
    file: Url,
    username: String,
    password: Option<Zeroizing<String>>,
}

impl WebDavTarget {
    /// A target for the collection at `url` (`http` or `https`, with no user
    /// name or password in it). An empty `username` sends no credentials.
    pub fn new(url: &str, username: &str, password: Option<&str>) -> Result<Self, SyncTargetError> {
        let collection = collection_url(url).ok_or_else(|| {
            SyncTargetError::Unreachable("not an http or https URL of a collection".into())
        })?;
        let file = collection
            .join(SYNC_FILE_NAME)
            .map_err(|e| SyncTargetError::Unreachable(e.to_string()))?;
        if rustls::crypto::CryptoProvider::get_default().is_none() {
            // Another caller may have installed one meanwhile; either is fine.
            let _ = rustls::crypto::ring::default_provider().install_default();
        }
        let client = Client::builder()
            .timeout(TIMEOUT)
            .connect_timeout(TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| SyncTargetError::Unavailable(e.to_string()))?;
        Ok(Self {
            client,
            collection,
            file,
            username: username.to_owned(),
            password: password.map(|p| Zeroizing::new(p.to_owned())),
        })
    }

    fn request(&self, method: Method, url: &Url) -> RequestBuilder {
        let request = self.client.request(method, url.clone());
        if self.username.is_empty() {
            request
        } else {
            request.basic_auth(&self.username, self.password.as_deref().map(String::as_str))
        }
    }

    async fn read_file(&self) -> Result<Option<Versioned>, SyncTargetError> {
        for attempt in 1..=WEAK_ETAG_TRIES {
            let response = send(self.request(Method::GET, &self.file)).await?;
            match response.status() {
                StatusCode::OK => {}
                StatusCode::NOT_FOUND => return self.check_collection().await.map(|()| None),
                status => return Err(status_error(status)),
            }
            let etag = etag(&response);
            let bytes = body(response).await?;
            match etag {
                Some(tag) if !tag.starts_with("W/") => {
                    return Ok(Some(Versioned {
                        bytes,
                        revision: Revision(tag),
                        others: Vec::new(),
                    }))
                }
                Some(_) if attempt < WEAK_ETAG_TRIES => tokio::time::sleep(WEAK_ETAG_WAIT).await,
                _ => break,
            }
        }
        Err(SyncTargetError::Unavailable(
            "the WebDAV server sends no strong ETag".into(),
        ))
    }

    /// `Ok` when the collection exists (the file is merely absent).
    async fn check_collection(&self) -> Result<(), SyncTargetError> {
        let propfind = Method::from_bytes(b"PROPFIND").expect("a valid method");
        let response = send(
            self.request(propfind, &self.collection)
                .header("Depth", "0"),
        )
        .await?;
        match response.status() {
            status if status.is_success() => Ok(()),
            StatusCode::METHOD_NOT_ALLOWED => Err(SyncTargetError::Unavailable(
                "the URL is not a WebDAV collection".into(),
            )),
            status => Err(status_error(status)),
        }
    }

    async fn write_file(
        &self,
        bytes: &[u8],
        expected: Option<&Revision>,
    ) -> Result<Revision, SyncTargetError> {
        let request = self
            .request(Method::PUT, &self.file)
            .header(CONTENT_TYPE, "application/octet-stream")
            .body(bytes.to_vec());
        let request = match expected {
            Some(revision) => request.header(IF_MATCH, &revision.0),
            None => request.header(IF_NONE_MATCH, "*"),
        };
        let response = send(request).await?;
        let status = response.status();
        if !status.is_success() {
            return Err(status_error(status));
        }
        if let Some(tag) = etag(&response) {
            return Ok(Revision(tag));
        }
        // Many servers answer a PUT without an ETag. The one HEAD gives may
        // be weak or already another writer's: it is only recorded, since
        // the next round reads (and writes against) the ETag of its own GET.
        let response = send(self.request(Method::HEAD, &self.file)).await?;
        if !response.status().is_success() {
            return Err(status_error(response.status()));
        }
        etag(&response)
            .map(Revision)
            .ok_or_else(|| SyncTargetError::Unavailable("the WebDAV server sends no ETag".into()))
    }
}

impl SyncTarget for WebDavTarget {
    fn read(&self) -> BoxFuture<'_, Result<Option<Versioned>, SyncTargetError>> {
        Box::pin(self.read_file())
    }

    fn write<'a>(
        &'a self,
        bytes: &'a [u8],
        expected: Option<&'a Revision>,
    ) -> BoxFuture<'a, Result<Revision, SyncTargetError>> {
        Box::pin(self.write_file(bytes, expected))
    }
}

/// `url` as a collection URL ending in `/`, if it is a plain http(s) URL.
fn collection_url(url: &str) -> Option<Url> {
    let mut url = Url::parse(url.trim()).ok()?;
    let plain = matches!(url.scheme(), "http" | "https")
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none();
    if !plain {
        return None;
    }
    url.set_query(None);
    url.set_fragment(None);
    if !url.path().ends_with('/') {
        let path = format!("{}/", url.path());
        url.set_path(&path);
    }
    Some(url)
}

fn etag(response: &Response) -> Option<String> {
    response
        .headers()
        .get(ETAG)
        .and_then(|value| value.to_str().ok())
        .map(|tag| tag.trim().to_owned())
        .filter(|tag| !tag.is_empty())
}

/// The response body, refused once it is larger than any sync file can be.
async fn body(mut response: Response) -> Result<Vec<u8>, SyncTargetError> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(transport_error)? {
        if bytes.len() + chunk.len() > MAX_FILE_SIZE {
            return Err(SyncTargetError::Io(io::Error::other(
                "the sync file is larger than 16 MiB",
            )));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn send(request: RequestBuilder) -> Result<Response, SyncTargetError> {
    request.send().await.map_err(transport_error)
}

fn status_error(status: StatusCode) -> SyncTargetError {
    match status {
        StatusCode::PRECONDITION_FAILED => SyncTargetError::Conflict,
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => SyncTargetError::Unauthorized,
        // A PUT into a collection that does not exist is 409 (RFC 4918).
        StatusCode::NOT_FOUND | StatusCode::CONFLICT => SyncTargetError::NotFound,
        status => SyncTargetError::Unreachable(format!("the server answered {status}")),
    }
}

fn transport_error(error: reqwest::Error) -> SyncTargetError {
    if is_certificate_error(&error) {
        return SyncTargetError::Certificate;
    }
    let mut message = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        message.push_str(": ");
        message.push_str(&cause.to_string());
        source = cause.source();
    }
    SyncTargetError::Unreachable(message)
}

/// Whether TLS refused the server's certificate somewhere in `error`'s
/// chain (rustls errors reach here wrapped in `io::Error`s, whose `source`
/// skips the wrapped error itself).
fn is_certificate_error(error: &(dyn StdError + 'static)) -> bool {
    let mut next = Some(error);
    while let Some(error) = next {
        if let Some(rustls::Error::InvalidCertificate(_)) = error.downcast_ref::<rustls::Error>() {
            return true;
        }
        if let Some(inner) = error
            .downcast_ref::<io::Error>()
            .and_then(io::Error::get_ref)
        {
            if is_certificate_error(inner) {
                return true;
            }
        }
        next = error.source();
    }
    false
}
