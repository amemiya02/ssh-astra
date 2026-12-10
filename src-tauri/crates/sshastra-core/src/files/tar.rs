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

    async fn skip(&mut self, mut bytes: u64) -> FsResult<()> {
        let mut buf = [0u8; 8192];
        while bytes > 0 {
            let chunk = (bytes as usize).min(buf.len());
            self.inner
                .read_exact(&mut buf[..chunk])
                .await
                .map_err(|_| malformed("truncated entry"))?;
            bytes -= chunk as u64;
        }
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
        self.skip(padding(size) as u64).await?;
        Ok(data)
    }

    /// The next entry's header, or `None` at the end of the archive. The
    /// previous entry's contents must have been read in full.
    pub(super) async fn next(&mut self) -> FsResult<Option<Header>> {
        let previous = std::mem::take(&mut self.pending_padding);
        self.skip(previous as u64).await?;
        let mut long_path = None;
        let mut pax_size: Option<u64> = None;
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
            let raw_size = number(&b[124..136])?;
            let flag = b[156];
            match flag {
                b'L' => {
                    let data = self.read_data(raw_size).await?;
                    long_path = Some(text(&data)?);
                    continue;
                }
                b'x' => {
                    let data = self.read_data(raw_size).await?;
                    let fields = pax_fields(&data)?;
                    if let Some(path) = fields.path {
                        long_path = Some(path);
                    }
                    if let Some(sz) = fields.size {
                        pax_size = Some(sz);
                    }
                    continue;
                }
                // Long link names and global headers say nothing about
                // where an entry goes.
                b'K' | b'g' => {
                    self.read_data(raw_size).await?;
                    continue;
                }
                _ => {}
            }
            let size = pax_size.take().unwrap_or(raw_size);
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
                    let skip = size
                        .checked_add(padding(size) as u64)
                        .ok_or_else(|| malformed("entry too large"))?;
                    self.skip(skip).await?;
                }
                0
            };
            return Ok(Some(Header { path, kind, size }));
        }
    }
}

struct PaxFields {
    path: Option<String>,
    size: Option<u64>,
}

/// The `path` and `size` records of a pax extended header.
fn pax_fields(data: &[u8]) -> FsResult<PaxFields> {
    let mut rest = data;
    let mut path = None;
    let mut size = None;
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
        } else if let Some(value) = record.strip_prefix(b"size=") {
            let parsed = std::str::from_utf8(value)
                .ok()
                .and_then(|s| s.parse::<u64>().ok())
                .ok_or_else(|| malformed("pax size"))?;
            size = Some(parsed);
        }
        rest = &rest[len..];
    }
    Ok(PaxFields { path, size })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn finish_checksum(block: &mut [u8; BLOCK]) {
        block[148..156].fill(b' ');
        let sum: u64 = block.iter().map(|&b| u64::from(b)).sum();
        let field = format!("{sum:06o}\0 ");
        block[148..156].copy_from_slice(field.as_bytes());
    }

    #[tokio::test]
    async fn a4_3_pax_size_supports_over_8gib_and_huge_non_regular_skip_does_not_oom() {
        // 1. PAX extended header with size=9000000000 (> 8 GiB)
        let rec = b"19 size=9000000000\n";
        let mut archive = Vec::new();
        let mut pax_hdr = [0u8; BLOCK];
        pax_hdr[..3].copy_from_slice(b"pax");
        let sz_oct = format!("{:011o}\0", rec.len());
        pax_hdr[124..136].copy_from_slice(sz_oct.as_bytes());
        pax_hdr[156] = b'x';
        finish_checksum(&mut pax_hdr);
        archive.extend_from_slice(&pax_hdr);
        archive.extend_from_slice(rec);
        archive.resize(archive.len() + padding(rec.len() as u64), 0);

        let mut file_hdr = [0u8; BLOCK];
        file_hdr[..7].copy_from_slice(b"big.bin");
        file_hdr[124..136].copy_from_slice(b"00000000000\0");
        file_hdr[156] = b'0';
        finish_checksum(&mut file_hdr);
        archive.extend_from_slice(&file_hdr);

        let mut reader = Reader::new(&archive[..]);
        let hdr = reader.next().await.unwrap().unwrap();
        assert_eq!(hdr.path, "big.bin");
        assert_eq!(hdr.size, 9_000_000_000);

        // 2. Non-regular entry claiming 10 GB on truncated stream returns malformed without OOM!
        let mut dir_hdr = [0u8; BLOCK];
        dir_hdr[..3].copy_from_slice(b"dir");
        dir_hdr[124] = 0x80; // base-256
        dir_hdr[128..136].copy_from_slice(&10_000_000_000u64.to_be_bytes());
        dir_hdr[156] = b'5';
        finish_checksum(&mut dir_hdr);
        let mut reader2 = Reader::new(&dir_hdr[..]);
        assert!(reader2.next().await.is_err());
    }
}
