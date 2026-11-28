//! The tar format as packed folder transfers use it: headers SSH Astra writes
//! for an upload, and headers it reads from the server's archive on a
//! download. Reading accepts GNU and POSIX (pax) long names; what an entry
//! may be is for the caller to judge.

use tokio::io::{AsyncRead, AsyncReadExt};

use super::{FsError, FsResult};

pub(super) const BLOCK: usize = 512;

/// The longest path a GNU long-name entry may carry.
const MAX_PATH: u64 = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum EntryKind {
    File,
    Dir,
    Symlink,
    HardLink,
    /// Devices, FIFOs and anything else.
    Other(u8),
}

/// One entry's header.
#[derive(Debug)]
pub(super) struct Header {
    pub path: String,
    pub kind: EntryKind,
    pub size: u64,
}

/// The mode of a file whose own is not kept: an extractor that applies its
/// umask creates it as SFTP creates a new file.
pub(super) const FILE_MODE: u32 = 0o666;

/// The mode of a folder: an extractor that applies its umask creates it as
/// SFTP creates a new folder.
pub(super) const DIR_MODE: u32 = 0o777;

/// The header blocks of one entry, with permission bits `mode` and
/// modification time `modified` (seconds): a GNU long-name entry first when
/// the path does not fit the 100-byte name field.
pub(super) fn header(path: &str, dir: bool, size: u64, mode: u32, modified: u64) -> Vec<u8> {
    let name = if dir {
        format!("{path}/")
    } else {
        path.to_owned()
    };
    let mut out = Vec::with_capacity(BLOCK * 2);
    if name.len() > 100 {
        let long = format!("{name}\0");
        out.extend_from_slice(&block("././@LongLink", b'L', 0o644, long.len() as u64, 0));
        out.extend_from_slice(long.as_bytes());
        out.resize(out.len() + padding(long.len() as u64), 0);
    }
    let flag = if dir { b'5' } else { b'0' };
    out.extend_from_slice(&block(&name, flag, mode, size, modified));
    out
}

/// The two zero blocks that end an archive.
pub(super) fn end() -> [u8; BLOCK * 2] {
    [0; BLOCK * 2]
}

/// Zero bytes after `size` bytes of contents, up to the next block.
pub(super) fn padding(size: u64) -> usize {
    ((BLOCK as u64 - size % BLOCK as u64) % BLOCK as u64) as usize
}

fn block(name: &str, flag: u8, mode: u32, size: u64, modified: u64) -> [u8; BLOCK] {
    let mut b = [0u8; BLOCK];
    let bytes = name.as_bytes();
    let n = bytes.len().min(100);
    b[..n].copy_from_slice(&bytes[..n]);
    octal(&mut b[100..108], u64::from(mode));
    octal(&mut b[108..116], 0);
    octal(&mut b[116..124], 0);
    if size < 0o77777777777 {
        octal(&mut b[124..136], size);
    } else {
        // GNU base-256 for sizes past 8 GiB.
        b[124] = 0x80;
        for (i, byte) in size.to_be_bytes().iter().enumerate() {
            b[128 + i] = *byte;
        }
    }
    octal(&mut b[136..148], modified);
    b[156] = flag;
    // GNU magic and version.
    b[257..265].copy_from_slice(b"ustar  \0");
    b[148..156].fill(b' ');
    let sum: u32 = b.iter().map(|&x| u32::from(x)).sum();
    let field = format!("{sum:06o}\0 ");
    b[148..156].copy_from_slice(field.as_bytes());
    b
}

fn octal(field: &mut [u8], value: u64) {
    let digits = field.len() - 1;
    let text = format!("{value:0digits$o}");
    field[..digits].copy_from_slice(&text.as_bytes()[text.len() - digits..]);
    field[digits] = 0;
}

fn malformed(what: &str) -> FsError {
    FsError::ArchiveFailed(format!("malformed archive: {what}"))
}

fn number(field: &[u8]) -> FsResult<u64> {
    if field.first().is_some_and(|b| b & 0x80 != 0) {
        if field[0] != 0x80 || field[1..field.len() - 8].iter().any(|&b| b != 0) {
            return Err(malformed("size"));
        }
        let mut bytes = [0u8; 8];
        bytes.copy_from_slice(&field[field.len() - 8..]);
        return Ok(u64::from_be_bytes(bytes));
    }
    let text: Vec<u8> = field
        .iter()
        .copied()
        .skip_while(|b| *b == b' ')
        .take_while(|b| *b != 0 && *b != b' ')
        .collect();
    if text.is_empty() {
        return Ok(0);
    }
    let text = std::str::from_utf8(&text).map_err(|_| malformed("number"))?;
    u64::from_str_radix(text, 8).map_err(|_| malformed("number"))
}

fn text(field: &[u8]) -> FsResult<String> {
    let end = field.iter().position(|&b| b == 0).unwrap_or(field.len());
    String::from_utf8(field[..end].to_vec()).map_err(|_| malformed("name is not UTF-8"))
}

/// Reads entries one after another: [`Self::next`] for a header, then
/// exactly its `size` bytes through [`Self::contents`].
pub(super) struct Reader<R> {
    inner: R,
    /// Padding after the last entry's contents, still to skip.
    pending_padding: usize,
}

impl<R: AsyncRead + Unpin> Reader<R> {
    pub(super) fn new(inner: R) -> Self {
        Self {
            inner,
            pending_padding: 0,
        }
    }

    pub(super) fn contents(&mut self, size: u64) -> tokio::io::Take<&mut R> {
        self.pending_padding = padding(size);
        (&mut self.inner).take(size)
    }

    async fn read_block(&mut self) -> FsResult<Option<[u8; BLOCK]>> {
        let mut b = [0u8; BLOCK];
        let mut filled = 0;
        while filled < BLOCK {
            let n = self
                .inner
                .read(&mut b[filled..])
                .await
                .map_err(|e| FsError::ArchiveFailed(e.to_string()))?;
            if n == 0 {
                return if filled == 0 {
                    Ok(None)
                } else {
                    Err(malformed("truncated header"))
                };
            }
            filled += n;
        }
        Ok(Some(b))
    }

    async fn skip(&mut self, bytes: usize) -> FsResult<()> {
        let mut rest = vec![0u8; bytes];
        self.inner
            .read_exact(&mut rest)
            .await
            .map_err(|_| malformed("truncated entry"))?;
        Ok(())
    }

    async fn read_data(&mut self, size: u64) -> FsResult<Vec<u8>> {
        if size > MAX_PATH {
            return Err(malformed("extended header too long"));
        }
        let mut data = vec![0u8; size as usize];
        self.inner
            .read_exact(&mut data)
            .await
            .map_err(|_| malformed("truncated entry"))?;
        self.skip(padding(size)).await?;
        Ok(data)
    }

    /// The next entry's header, or `None` at the end of the archive. The
    /// previous entry's contents must have been read in full.
    pub(super) async fn next(&mut self) -> FsResult<Option<Header>> {
        let previous = std::mem::take(&mut self.pending_padding);
        self.skip(previous).await?;
        let mut long_path = None;
        loop {
            let Some(b) = self.read_block().await? else {
                return Ok(None);
            };
            if b.iter().all(|&x| x == 0) {
                return Ok(None);
            }
            let stored = number(&b[148..156])?;
            let mut sum_block = b;
            sum_block[148..156].fill(b' ');
            let sum: u64 = sum_block.iter().map(|&x| u64::from(x)).sum();
            if sum != stored {
                return Err(malformed("checksum"));
            }
            let size = number(&b[124..136])?;
            let flag = b[156];
            match flag {
                b'L' => {
                    let data = self.read_data(size).await?;
                    long_path = Some(text(&data)?);
                    continue;
                }
                b'x' => {
                    let data = self.read_data(size).await?;
                    if let Some(path) = pax_path(&data)? {
                        long_path = Some(path);
                    }
                    continue;
                }
                // Long link names and global headers say nothing about
                // where an entry goes.
                b'K' | b'g' => {
                    self.read_data(size).await?;
                    continue;
                }
                _ => {}
            }
            let path = match long_path.take() {
                Some(path) => path,
                None => {
                    let name = text(&b[..100])?;
                    let prefix = if &b[257..263] == b"ustar\0" {
                        text(&b[345..500])?
                    } else {
                        String::new()
                    };
                    if prefix.is_empty() {
                        name
                    } else {
                        format!("{prefix}/{name}")
                    }
                }
            };
            let kind = match flag {
                b'0' | 0 | b'7' => {
                    if path.ends_with('/') {
                        EntryKind::Dir
                    } else {
                        EntryKind::File
                    }
                }
                b'5' => EntryKind::Dir,
                b'2' => EntryKind::Symlink,
                b'1' => EntryKind::HardLink,
                other => EntryKind::Other(other),
            };
            let size = if matches!(kind, EntryKind::File) {
                size
            } else {
                // Only regular files carry contents a caller reads.
                self.pending_padding = 0;
                if size > 0 {
                    let skip = size as usize + padding(size);
                    self.skip(skip).await?;
                }
                0
            };
            return Ok(Some(Header { path, kind, size }));
        }
    }
}

/// The `path` record of a pax extended header.
fn pax_path(data: &[u8]) -> FsResult<Option<String>> {
    let mut rest = data;
    let mut path = None;
    while !rest.is_empty() {
        let space = rest
            .iter()
            .position(|&b| b == b' ')
            .ok_or_else(|| malformed("pax record"))?;
        let len: usize = std::str::from_utf8(&rest[..space])
            .ok()
            .and_then(|n| n.parse().ok())
            .filter(|&n| n > space + 1 && n <= rest.len())
            .ok_or_else(|| malformed("pax record"))?;
        let record = &rest[space + 1..len - 1];
        if let Some(value) = record.strip_prefix(b"path=") {
            path = Some(String::from_utf8(value.to_vec()).map_err(|_| malformed("pax path"))?);
        }
        rest = &rest[len..];
    }
    Ok(path)
}
