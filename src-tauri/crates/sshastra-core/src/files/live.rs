//! [`LiveHostFs`]: a Host's files over whatever session its live Connection
//! has at the time of each request.

use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::oneshot;

use super::{
    ArchiveTools, DiskSpace, FileChecksum, FileEntry, FileReader, FileStat, FileWriter,
    FsCapabilities, FsResult, KeptMetadata, NameSearchMode, NameSearchResult, OpenRemote,
    OwnerNames, PackedKeep, PackedRead, PackedWrite, RemoteFs,
};
use crate::ssh::BoxFuture;

/// A [`RemoteFs`] that asks `open` for a session on every request (the app
/// passes `ConnectionManager::live_sftp`). A remote edit outlives File panel
/// sessions and Connections, so after a reconnect its next save uploads
/// over the new Connection.
pub struct LiveHostFs {
    open: OpenRemote,
    /// What the session handed out last supports: SFTP until one says
    /// otherwise (Limited file access where the Host has no SFTP).
    capabilities: Mutex<FsCapabilities>,
}

impl LiveHostFs {
    pub fn new(open: OpenRemote) -> Self {
        Self {
            open,
            capabilities: Mutex::new(FsCapabilities::ALL),
        }
    }

    async fn fs(&self) -> FsResult<Arc<dyn RemoteFs>> {
        let fs = (self.open)().await?;
        *self.capabilities.lock().unwrap_or_else(|p| p.into_inner()) = fs.capabilities();
        Ok(fs)
    }
}

impl RemoteFs for LiveHostFs {
    fn capabilities(&self) -> FsCapabilities {
        *self.capabilities.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn open_handle_limit(&self) -> BoxFuture<'_, Option<usize>> {
        Box::pin(async move { self.fs().await.ok()?.open_handle_limit().await })
    }

    fn home(&self) -> BoxFuture<'_, FsResult<String>> {
        Box::pin(async move { self.fs().await?.home().await })
    }

    fn canonicalize<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<String>> {
        Box::pin(async move { self.fs().await?.canonicalize(path).await })
    }

    fn list_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<Vec<FileEntry>>> {
        Box::pin(async move { self.fs().await?.list_dir(path).await })
    }

    fn list_dir_no_follow<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<Vec<FileEntry>>> {
        Box::pin(async move { self.fs().await?.list_dir_no_follow(path).await })
    }

    fn stat<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileStat>> {
        Box::pin(async move { self.fs().await?.stat(path).await })
    }

    fn lstat<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileStat>> {
        Box::pin(async move { self.fs().await?.lstat(path).await })
    }

    fn copy_on_host<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.fs().await?.copy_on_host(from, to).await })
    }

    fn read_link<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<String>> {
        Box::pin(async move { self.fs().await?.read_link(path).await })
    }

    fn create_symlink<'a>(&'a self, target: &'a str, link: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.fs().await?.create_symlink(target, link).await })
    }

    fn folder_size<'a>(
        &'a self,
        path: &'a str,
        cancelled: oneshot::Receiver<()>,
    ) -> BoxFuture<'a, FsResult<Option<u64>>> {
        Box::pin(async move { self.fs().await?.folder_size(path, cancelled).await })
    }

    fn checksum<'a>(
        &'a self,
        path: &'a str,
        cancelled: oneshot::Receiver<()>,
    ) -> BoxFuture<'a, FsResult<Option<FileChecksum>>> {
        Box::pin(async move { self.fs().await?.checksum(path, cancelled).await })
    }

    fn owner_names(
        &self,
        uid: Option<u32>,
        gid: Option<u32>,
    ) -> BoxFuture<'_, FsResult<OwnerNames>> {
        Box::pin(async move { self.fs().await?.owner_names(uid, gid).await })
    }

    fn disk_space<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<Option<DiskSpace>>> {
        Box::pin(async move { self.fs().await?.disk_space(path).await })
    }

    fn search_names<'a>(
        &'a self,
        path: &'a str,
        query: &'a str,
        mode: NameSearchMode,
        cancelled: oneshot::Receiver<()>,
    ) -> BoxFuture<'a, FsResult<Option<NameSearchResult>>> {
        Box::pin(async move {
            self.fs()
                .await?
                .search_names(path, query, mode, cancelled)
                .await
        })
    }

    fn create_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.fs().await?.create_dir(path).await })
    }

    fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.fs().await?.rename(from, to).await })
    }

    fn environment_variable<'a>(
        &'a self,
        name: &'a str,
    ) -> BoxFuture<'a, FsResult<Option<String>>> {
        Box::pin(async move { self.fs().await?.environment_variable(name).await })
    }

    fn compress<'a>(
        &'a self,
        directory: &'a str,
        names: &'a [String],
        archive: &'a str,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.fs().await?.compress(directory, names, archive).await })
    }

    fn archive_tools(&self) -> BoxFuture<'_, FsResult<ArchiveTools>> {
        Box::pin(async move { self.fs().await?.archive_tools().await })
    }

    fn extract_archive<'a>(
        &'a self,
        directory: &'a str,
        archive: &'a str,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.fs().await?.extract_archive(directory, archive).await })
    }

    fn packed_available(&self) -> BoxFuture<'_, bool> {
        Box::pin(async move {
            match self.fs().await {
                Ok(fs) => fs.packed_available().await,
                Err(_) => false,
            }
        })
    }

    fn read_packed<'a>(
        &'a self,
        root: &'a str,
        members: &'a [String],
    ) -> BoxFuture<'a, FsResult<PackedRead>> {
        Box::pin(async move { self.fs().await?.read_packed(root, members).await })
    }

    fn write_packed<'a>(
        &'a self,
        base: &'a str,
        roots: &'a [String],
        keep: PackedKeep,
    ) -> BoxFuture<'a, FsResult<PackedWrite>> {
        Box::pin(async move { self.fs().await?.write_packed(base, roots, keep).await })
    }

    fn remove_file<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.fs().await?.remove_file(path).await })
    }

    fn remove_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.fs().await?.remove_dir(path).await })
    }

    fn set_permissions<'a>(&'a self, path: &'a str, mode: u32) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.fs().await?.set_permissions(path, mode).await })
    }

    fn set_metadata<'a>(
        &'a self,
        path: &'a str,
        change: KeptMetadata,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.fs().await?.set_metadata(path, change).await })
    }

    fn set_ownership<'a>(
        &'a self,
        path: &'a str,
        uid: Option<u32>,
        gid: Option<u32>,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.fs().await?.set_ownership(path, uid, gid).await })
    }

    fn open_read_at<'a>(
        &'a self,
        path: &'a str,
        offset: u64,
    ) -> BoxFuture<'a, FsResult<FileReader>> {
        Box::pin(async move {
            let fs = self.fs().await?;
            let file = fs.open_read_at(path, offset).await?;
            Ok(Box::new(WithSession { file, _fs: fs }) as FileReader)
        })
    }

    fn open_write_at<'a>(
        &'a self,
        path: &'a str,
        offset: u64,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(async move {
            let fs = self.fs().await?;
            let file = fs.open_write_at(path, offset).await?;
            Ok(Box::new(WithSession { file, _fs: fs }) as FileWriter)
        })
    }

    fn create_write<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(async move {
            let fs = self.fs().await?;
            let file = fs.create_write(path).await?;
            Ok(Box::new(WithSession { file, _fs: fs }) as FileWriter)
        })
    }
    fn create_new<'a>(
        &'a self,
        path: &'a str,
        private: bool,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(async move {
            let fs = self.fs().await?;
            let file = fs.create_new(path, private).await?;
            Ok(Box::new(WithSession { file, _fs: fs }) as FileWriter)
        })
    }

    fn create_new_sized<'a>(
        &'a self,
        path: &'a str,
        private: bool,
        size: u64,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(async move {
            let fs = self.fs().await?;
            let file = fs.create_new_sized(path, private, size).await?;
            Ok(Box::new(WithSession { file, _fs: fs }) as FileWriter)
        })
    }

    fn create_write_sized<'a>(
        &'a self,
        path: &'a str,
        size: u64,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(async move {
            let fs = self.fs().await?;
            let file = fs.create_write_sized(path, size).await?;
            Ok(Box::new(WithSession { file, _fs: fs }) as FileWriter)
        })
    }

    fn publish_transfer<'a>(
        &'a self,
        from: &'a str,
        to: &'a str,
        overwrite: bool,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.fs().await?.publish_transfer(from, to, overwrite).await })
    }
}

/// An open file plus the session it was opened on, kept open for as long as
/// the file is.
struct WithSession<F> {
    file: F,
    _fs: Arc<dyn RemoteFs>,
}

impl AsyncRead for WithSession<FileReader> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.file).poll_read(cx, buf)
    }
}

impl AsyncWrite for WithSession<FileWriter> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.file).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.file).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.file).poll_shutdown(cx)
    }
}
