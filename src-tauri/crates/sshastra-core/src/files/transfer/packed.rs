//! Packed folder transfers: a folder with many files moves as one archive
//! stream between the local disk and the Host instead of one round trip or
//! more per file. Only files and folders new at the destination go into the
//! archive. Files the same as their source are skipped and conflicts all
//! asked about before anything is unpacked, and files to overwrite or keep
//! beside the existing one then copy one by one as usual. Files get their
//! source's time and permissions exactly when a file-by-file copy would give
//! them.
//!
//! A download unpacks each entry here, after checking it: a regular file
//! that was asked for, at its declared size, at a path inside the
//! destination. Links, other kinds of entries and anything else refuse the
//! archive. Each file is written to a staging name and published without
//! replacing anything. An upload is extracted by the Host into a private
//! folder and moved into place only once complete.
//!
//! Packing is only ever faster: when the Host lacks the tools, the archive is
//! refused or the stream fails, the files not yet in place copy one by one.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::watch;

use super::{
    interruptible, name, parent, Control, Inner, Item, Job, Resolution, Stop, TransferDirection,
    TransferId, CHUNK,
};
use crate::files::staged_write::Side;
use crate::files::tar::{self, EntryKind};
use crate::files::{
    FileEntry, FileKind, FileStat, FsError, FsResult, PackedKeep, PackedPublished, PackedRead,
    PackedWrite, RemoteFs,
};

/// A folder with fewer files copies file by file: the archive's start-up
/// costs a few round trips, about what that many files cost in parallel.
pub(super) const MIN_FILES: usize = 32;

/// The most bytes of root names an upload passes on the Host's command line.
const MAX_ROOT_BYTES: usize = 96 * 1024;

/// What the destination holds at a source entry's path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Found {
    New,
    Dir,
    File,
}

impl Inner {
    /// Moves what it can of a folder transfer as one archive. `None`: copy
    /// every item file by file (files already done are skipped). `Some`: the
    /// items still to copy file by file, the files to overwrite or keep
    /// beside the existing one and the folders above them.
    pub(super) async fn pack(
        &self,
        id: TransferId,
        job: &Job,
        source: &Side,
        target: &Side,
        items: &[Item],
        control: &mut watch::Receiver<Control>,
    ) -> Result<Option<Vec<Item>>, Stop> {
        let remote = match (job.direction, source, target) {
            (TransferDirection::Upload, Side::Local(..), Side::Remote(fs, ..))
            | (TransferDirection::Download, Side::Remote(fs, ..), Side::Local(..)) => fs.clone(),
            _ => return Ok(None),
        };
        let files = items.iter().filter(|item| item.stat.is_some()).count();
        let folder = items
            .first()
            .is_some_and(|item| item.rel.is_empty() && item.stat.is_none());
        {
            let mut st = self.lock();
            let allowed = st.pack_folders;
            let entry = st
                .entries
                .get_mut(&id)
                .expect("a running transfer is listed");
            entry.answers.clear();
            if !allowed
                || job.private
                || !folder
                || files < MIN_FILES
                || entry.packed_tried
                || !entry.done.is_empty()
                || !entry.partials.is_empty()
            {
                return Ok(None);
            }
        }
        if !remote.capabilities().packed {
            return Ok(None);
        }
        let available = {
            let _probing = self.quiet(id);
            interruptible(control, true, async {
                Ok::<_, FsError>(remote.packed_available().await)
            })
            .await?
        };
        if !available {
            return Ok(None);
        }
        self.lock()
            .entries
            .get_mut(&id)
            .expect("a running transfer is listed")
            .packed_tried = true;

        let scanned = {
            // Listing the destination's folders moves no bytes either.
            let _scanning = self.quiet(id);
            interruptible(control, true, scan(target, items)).await
        };
        let (found, existing) = match scanned {
            Ok(Some(found)) => found,
            Ok(None) => return Ok(None),
            Err(Stop::Failed(error)) => {
                log::info!(
                    "transfer id={} packed=skipped error={}",
                    id.0,
                    error.log_kind()
                );
                return Ok(None);
            }
            Err(stop) => return Err(stop),
        };

        // Every conflict is answered before anything is unpacked.
        let mut kept = Vec::new();
        for item in items {
            let Some(stat) = &item.stat else { continue };
            if found[&item.rel] != Found::File {
                continue;
            }
            let destination = target.at(&item.rel);
            let resolution = match existing.get(&item.rel) {
                Some(there) if self.skips(stat, there) => Resolution::Skip,
                listed => {
                    let there = match listed {
                        Some(there) => there.clone(),
                        // Listed without a size: the question shows the file's.
                        None => interruptible(control, true, destination.stat()).await?,
                    };
                    let path = destination.display();
                    let settled = self.settle_conflict(id, path, stat, &there);
                    interruptible(control, true, settled).await?
                }
            };
            if resolution != Resolution::Skip {
                kept.push(item.rel.as_str());
                self.lock()
                    .entries
                    .get_mut(&id)
                    .expect("a running transfer is listed")
                    .answers
                    .insert(item.rel.clone(), resolution);
            } else {
                self.set_file_offset(id, &item.rel, 0);
                self.progress(id, &item.rel, stat.size);
                self.file_done(id, &item.rel, stat.size);
            }
        }

        let fresh: Vec<&Item> = items
            .iter()
            .filter(|item| found[&item.rel] == Found::New)
            .collect();
        let fresh_files = fresh.iter().filter(|item| item.stat.is_some()).count();
        if fresh_files < MIN_FILES {
            return Ok(None);
        }
        let result = match job.direction {
            TransferDirection::Download => {
                self.unpack(id, &remote, source, target, &fresh, control)
                    .await
            }
            _ => {
                self.send(id, &remote, source, target, &fresh, &found, control)
                    .await
            }
        };
        self.settle_progress(id);
        match result {
            Ok(()) => {}
            Err(Stop::Failed(error)) => {
                log::warn!(
                    "transfer id={} packed=fallback error={}",
                    id.0,
                    error.log_kind()
                );
                return Ok(None);
            }
            Err(stop) => return Err(stop),
        }
        let complete = {
            let st = self.lock();
            let done = &st.entries[&id].done;
            fresh
                .iter()
                .filter(|item| item.stat.is_some())
                .all(|item| done.contains(&item.rel))
        };
        if !complete {
            return Ok(None);
        }
        log::info!("transfer id={} packed=done files={fresh_files}", id.0);
        let kept_set: HashSet<&str> = kept.iter().copied().collect();
        let rest = items
            .iter()
            .filter(|item| match item.stat {
                Some(_) => kept_set.contains(item.rel.as_str()),
                None => kept.iter().any(|file| within(file, &item.rel)),
            })
            .cloned()
            .collect();
        Ok(Some(rest))
    }

    /// Counts only finished files as done, once the stream stopped.
    fn settle_progress(&self, id: TransferId) {
        {
            let mut st = self.lock();
            let Some(entry) = st.entries.get_mut(&id) else {
                return;
            };
            entry.active.clear();
            entry.info.bytes_done = entry.completed_bytes;
            let snapshot = entry.info.clone();
            st.events.push_back(snapshot);
        }
        self.publish();
    }

    /// Downloads `fresh` through one archive from the Host.
    async fn unpack(
        &self,
        id: TransferId,
        remote: &Arc<dyn RemoteFs>,
        source: &Side,
        target: &Side,
        fresh: &[&Item],
        control: &mut watch::Receiver<Control>,
    ) -> Result<(), Stop> {
        let Side::Remote(_, root, _) = source else {
            unreachable!("a download's source is remote");
        };
        let root = interruptible(control, true, remote.canonicalize(root)).await?;
        // Folders cost nothing to make here; the archive brings only files.
        for item in fresh.iter().filter(|item| item.stat.is_none()) {
            interruptible(control, false, target.at(&item.rel).create_dir()).await?;
        }
        let mut declared: HashMap<String, u64> = fresh
            .iter()
            .filter_map(|item| Some((item.rel.clone(), item.stat.as_ref()?.size)))
            .collect();
        let members: Vec<String> = fresh
            .iter()
            .filter(|item| item.stat.is_some())
            .map(|item| item.rel.clone())
            .collect();
        let PackedRead { archive } =
            interruptible(control, true, remote.read_packed(&root, &members)).await?;
        let keep = self.lock().keep_metadata;
        let stats: HashMap<&str, &FileStat> = fresh
            .iter()
            .filter_map(|item| Some((item.rel.as_str(), item.stat.as_ref()?)))
            .collect();
        let mut reader = tar::Reader::new(tokio::io::BufReader::with_capacity(CHUNK, archive));
        let mut buf = vec![0; CHUNK];
        while let Some(header) = interruptible(control, true, reader.next()).await? {
            let rel = accept(&header, &mut declared)?;
            let size = header.size;
            let file = target.at(&rel);
            let temp = file.sibling()?.active_stage();
            let mut writer = interruptible(control, true, temp.create_new(false)).await?;
            self.set_file_offset(id, &rel, 0);
            let copied = async {
                let mut contents = reader.contents(size);
                let mut copied = 0;
                loop {
                    let want = self.limit.step(CHUNK);
                    let n = interruptible(control, true, async {
                        contents
                            .read(&mut buf[..want])
                            .await
                            .map_err(|e| FsError::ArchiveFailed(e.to_string()))
                    })
                    .await?;
                    if n == 0 {
                        break;
                    }
                    self.throttle(id, control, true, n).await?;
                    interruptible(control, true, async {
                        writer
                            .write_all(&buf[..n])
                            .await
                            .map_err(|e| temp.io_error(e))
                    })
                    .await?;
                    copied += n as u64;
                    self.progress(id, &rel, n as u64);
                }
                if copied != size {
                    return Err(FsError::ArchiveFailed("the archive ended early".into()).into());
                }
                interruptible(control, false, async {
                    writer.shutdown().await.map_err(|e| temp.io_error(e))
                })
                .await
            }
            .await;
            if copied.is_err() {
                // A local write may still be running in Tokio's blocking pool.
                let _ = writer.shutdown().await;
            }
            drop(writer);
            let published = match copied {
                Ok(()) => async {
                    if keep {
                        temp.keep_metadata(stats[rel.as_str()], None).await?;
                    }
                    temp.publish(&file, false).await
                }
                .await
                .map_err(Stop::from),
                Err(stop) => Err(stop),
            };
            if let Err(stop) = published {
                let _ = temp.remove().await;
                return Err(stop);
            }
            self.file_done(id, &rel, size);
        }
        Ok(())
    }

    /// Uploads `fresh` as one archive the Host extracts and moves into place.
    #[allow(clippy::too_many_arguments)]
    async fn send(
        &self,
        id: TransferId,
        remote: &Arc<dyn RemoteFs>,
        source: &Side,
        target: &Side,
        fresh: &[&Item],
        found: &HashMap<String, Found>,
        control: &mut watch::Receiver<Control>,
    ) -> Result<(), Stop> {
        let root_new = found[""] == Found::New;
        let (base, prefix) = if root_new {
            let Side::Remote(_, path, _) =
                interruptible(control, true, target.canonicalize_parent()).await?
            else {
                unreachable!("an upload's target is remote");
            };
            let (base, name) = path.rsplit_once('/').expect("an absolute path");
            let base = if base.is_empty() { "/" } else { base };
            (base.to_owned(), Some(name.to_owned()))
        } else {
            let Side::Remote(_, path, _) =
                interruptible(control, true, target.canonicalize()).await?
            else {
                unreachable!("an upload's target is remote");
            };
            (path, None)
        };
        let member = |rel: &str| match &prefix {
            Some(name) if rel.is_empty() => name.clone(),
            Some(name) => format!("{name}/{rel}"),
            None => rel.to_owned(),
        };
        // What is moved into place: the new folder, or each new entry whose
        // folder exists already.
        let roots: Vec<String> = match &prefix {
            Some(name) => vec![name.clone()],
            None => fresh
                .iter()
                .filter(|item| found.get(parent(&item.rel)) == Some(&Found::Dir))
                .map(|item| item.rel.clone())
                .collect(),
        };
        if roots.iter().map(|root| root.len() + 4).sum::<usize>() > MAX_ROOT_BYTES {
            return Err(FsError::ArchiveUnavailable.into());
        }
        let times = self.lock().keep_metadata;
        let keep = PackedKeep {
            times,
            // A source without modes (Windows) leaves every file to the
            // Host's defaults, as a file-by-file copy does.
            permissions: times
                && fresh
                    .iter()
                    .filter_map(|item| item.stat.as_ref())
                    .all(|stat| stat.permissions.is_some()),
        };
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let PackedWrite { archive, published } =
            interruptible(control, true, remote.write_packed(&base, &roots, keep)).await?;
        let mut archive = tokio::io::BufWriter::with_capacity(CHUNK, archive);

        let mut buf = vec![0; CHUNK];
        for item in fresh {
            let path = member(&item.rel);
            let Some(stat) = &item.stat else {
                // Folders are made fresh, as a file-by-file copy makes them.
                let modified = if times { now } else { 0 };
                let header = tar::header(&path, true, 0, tar::DIR_MODE, modified);
                interruptible(control, true, put(&mut archive, &header)).await?;
                continue;
            };
            let mode = match stat.permissions {
                Some(mode) if keep.permissions => mode & 0o7777,
                _ => tar::FILE_MODE,
            };
            let modified = match stat.modified {
                Some(modified) if times => modified,
                _ if times => now,
                _ => 0,
            };
            let header = tar::header(&path, false, stat.size, mode, modified);
            interruptible(control, true, put(&mut archive, &header)).await?;
            let file = source.at(&item.rel);
            let mut reader = interruptible(control, true, file.open_read_at(0)).await?;
            self.set_file_offset(id, &item.rel, 0);
            let mut remaining = stat.size;
            while remaining > 0 {
                let want = remaining.min(CHUNK as u64) as usize;
                let want = self.limit.step(want);
                let n = interruptible(control, true, async {
                    reader
                        .read(&mut buf[..want])
                        .await
                        .map_err(|e| file.io_error(e))
                })
                .await?;
                if n == 0 {
                    // The archive declared more bytes than the file has now.
                    return Err(FsError::ArchiveFailed(format!(
                        "{} changed while it was read",
                        file.display()
                    ))
                    .into());
                }
                self.throttle(id, control, true, n).await?;
                interruptible(control, true, put(&mut archive, &buf[..n])).await?;
                remaining -= n as u64;
                self.progress(id, &item.rel, n as u64);
            }
            const ZERO_PAD: [u8; 512] = [0; 512];
            let pad_len = tar::padding(stat.size);
            if pad_len > 0 {
                interruptible(control, true, put(&mut archive, &ZERO_PAD[..pad_len])).await?;
            }
        }
        interruptible(control, true, put(&mut archive, &tar::end())).await?;
        interruptible(control, true, async {
            archive
                .flush()
                .await
                .map_err(|e| FsError::ArchiveFailed(e.to_string()))
        })
        .await?;
        interruptible(control, true, async {
            archive
                .shutdown()
                .await
                .map_err(|e| FsError::ArchiveFailed(e.to_string()))
        })
        .await?;
        drop(archive);

        // Moving into place is not interrupted halfway. The Host may take a
        // while to finish unpacking first, which is no stall.
        let PackedPublished {
            roots: placed,
            result,
        } = {
            let _unpacking = self.quiet(id);
            published.await
        };
        let placed: HashSet<&str> = roots[..placed.min(roots.len())]
            .iter()
            .map(String::as_str)
            .collect();
        for item in fresh {
            let Some(stat) = &item.stat else { continue };
            let in_place = if prefix.is_some() {
                !placed.is_empty()
            } else {
                placed.iter().any(|root| within(&item.rel, root))
            };
            if in_place {
                self.file_done(id, &item.rel, stat.size);
            }
        }
        result.map_err(Stop::from)
    }
}

async fn put<W: tokio::io::AsyncWrite + Unpin>(archive: &mut W, bytes: &[u8]) -> FsResult<()> {
    archive
        .write_all(bytes)
        .await
        .map_err(|e| FsError::ArchiveFailed(e.to_string()))
}

/// Whether `rel` is `dir` or inside it (`""` holds everything).
fn within(rel: &str, dir: &str) -> bool {
    dir.is_empty()
        || rel == dir
        || rel
            .strip_prefix(dir)
            .is_some_and(|rest| rest.starts_with('/'))
}

/// What the destination holds for each item, by relative path, and the
/// metadata of the files there (when the listing gave their size). `None`
/// when something there (a link, or an entry of another kind) needs the
/// file-by-file rules.
async fn scan(target: &Side, items: &[Item]) -> FsResult<Option<Scanned>> {
    let root = match target.lstat().await {
        Ok(stat) if stat.kind == FileKind::Dir => Found::Dir,
        Ok(_) => return Ok(None),
        Err(FsError::NotFound(_)) => Found::New,
        Err(e) => return Err(e),
    };
    let mut found = HashMap::from([(String::new(), root)]);
    let mut existing = HashMap::new();
    let mut listings: HashMap<String, HashMap<String, FileEntry>> = HashMap::new();
    // A folder comes before its contents.
    for item in items.iter().filter(|item| !item.rel.is_empty()) {
        let dir = parent(&item.rel);
        let here = match found.get(dir) {
            Some(Found::New) => Found::New,
            Some(Found::Dir) => {
                if !listings.contains_key(dir) {
                    let entries = target.at(dir).list_dir_no_follow().await?;
                    let entries = entries.into_iter().map(|e| (e.name.clone(), e)).collect();
                    listings.insert(dir.to_owned(), entries);
                }
                let entry = listings[dir].get(name(&item.rel));
                match (entry.map(|e| e.kind), item.stat.is_some()) {
                    (None, _) => Found::New,
                    (Some(FileKind::Dir), false) => Found::Dir,
                    (Some(FileKind::File), true) => {
                        let entry = entry.expect("a listed file");
                        if !entry.size_unknown {
                            existing.insert(
                                item.rel.clone(),
                                FileStat {
                                    kind: FileKind::File,
                                    size: entry.size,
                                    modified: entry.modified,
                                    permissions: entry.permissions,
                                },
                            );
                        }
                        Found::File
                    }
                    _ => return Ok(None),
                }
            }
            _ => return Ok(None),
        };
        found.insert(item.rel.clone(), here);
    }
    Ok(Some((found, existing)))
}

/// [`scan`]'s findings: what is at each item's path, and the metadata of
/// the files there.
type Scanned = (HashMap<String, Found>, HashMap<String, FileStat>);

/// The relative path of an archive entry a download may unpack: a regular
/// file inside the destination that was asked for, at its declared size,
/// once. Anything else refuses the archive.
fn accept(header: &tar::Header, declared: &mut HashMap<String, u64>) -> FsResult<String> {
    let refuse = |why: &str| {
        Err(FsError::ArchiveFailed(format!(
            "refused archive entry {:?}: {why}",
            header.path
        )))
    };
    let path = header.path.strip_prefix("./").unwrap_or(&header.path);
    if path.starts_with('/') || path.split('/').any(|part| matches!(part, "" | "." | "..")) {
        return refuse("outside the destination");
    }
    match header.kind {
        EntryKind::File => {}
        EntryKind::Symlink | EntryKind::HardLink => return refuse("a link"),
        EntryKind::Dir | EntryKind::Other(_) => return refuse("not a file"),
    }
    match declared.remove(path) {
        None => refuse("not asked for"),
        Some(size) if size != header.size => refuse("a different size than listed"),
        Some(_) => Ok(path.to_owned()),
    }
}
