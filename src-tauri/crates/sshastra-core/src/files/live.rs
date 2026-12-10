//! [`LiveHostFs`]: a Host's files over whatever session its live Connection
//! has at the time of each request.

use std::sync::{Arc, Mutex};

use tokio::sync::oneshot;

use super::{
    ArchiveTools, DiskSpace, FileChecksum, FileEntry, FileReader, FileStat, FileWriter,
    FsCapabilities, FsResult, KeptMetadata, NameSearchMode, NameSearchResult, OpenRemote,
    OwnerNames, PackedKeep, PackedRead, PackedWrite, RemoteFs,
};
use crate::ssh::BoxFuture;
use crate::util::MutexExt;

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
        *self.capabilities.lock_or_recover() = fs.capabilities();
        Ok(fs)
    }
}

macro_rules! forward_fs {
    // Plain forwarding with lifetime `'a`
    ($(fn $name:ident<'a>(&'a self $(, $arg:ident: $ty:ty)*) -> $ret:ty;)*) => {
        $(
            fn $name<'a>(&'a self $(, $arg: $ty)*) -> BoxFuture<'a, FsResult<$ret>> {
                Box::pin(async move { self.fs().await?.$name($($arg),*).await })
            }
        )*
    };
}

macro_rules! forward_fs_elided {
    ($(fn $name:ident(&self $(, $arg:ident: $ty:ty)*) -> $ret:ty;)*) => {
        $(
            fn $name(&self $(, $arg: $ty)*) -> BoxFuture<'_, FsResult<$ret>> {
                Box::pin(async move { self.fs().await?.$name($($arg),*).await })
            }
        )*
    };
}

macro_rules! forward_fs_handle {
    ($(fn $name:ident<'a>(&'a self $(, $arg:ident: $ty:ty)*) -> $handle:ty;)*) => {
        $(
            fn $name<'a>(&'a self $(, $arg: $ty)*) -> BoxFuture<'a, FsResult<$handle>> {
                Box::pin(async move {
                    let fs = self.fs().await?;
                    let file = fs.$name($($arg),*).await?;
                    Ok(Box::new(WithSession { file, _fs: fs }) as $handle)
                })
            }
        )*
    };
}

impl RemoteFs for LiveHostFs {
    fn capabilities(&self) -> FsCapabilities {
        *self.capabilities.lock_or_recover()
    }

    fn open_handle_limit(&self) -> BoxFuture<'_, Option<usize>> {
        Box::pin(async move { self.fs().await.ok()?.open_handle_limit().await })
    }

    fn packed_available(&self) -> BoxFuture<'_, bool> {
        Box::pin(async move {
            match self.fs().await {
                Ok(fs) => fs.packed_available().await,
                Err(_) => false,
            }
        })
    }

    forward_fs_elided! {
        fn home(&self) -> String;
        fn owner_names(&self, uid: Option<u32>, gid: Option<u32>) -> OwnerNames;
        fn archive_tools(&self) -> ArchiveTools;
    }

    forward_fs! {
        fn canonicalize<'a>(&'a self, path: &'a str) -> String;
        fn list_dir<'a>(&'a self, path: &'a str) -> Vec<FileEntry>;
        fn list_dir_no_follow<'a>(&'a self, path: &'a str) -> Vec<FileEntry>;
        fn stat<'a>(&'a self, path: &'a str) -> FileStat;
        fn lstat<'a>(&'a self, path: &'a str) -> FileStat;
        fn copy_on_host<'a>(&'a self, from: &'a str, to: &'a str) -> ();
        fn read_link<'a>(&'a self, path: &'a str) -> String;
        fn create_symlink<'a>(&'a self, target: &'a str, link: &'a str) -> ();
        fn folder_size<'a>(&'a self, path: &'a str, cancelled: oneshot::Receiver<()>) -> Option<u64>;
        fn checksum<'a>(&'a self, path: &'a str, cancelled: oneshot::Receiver<()>) -> Option<FileChecksum>;
        fn disk_space<'a>(&'a self, path: &'a str) -> Option<DiskSpace>;
        fn search_names<'a>(&'a self, path: &'a str, query: &'a str, mode: NameSearchMode, cancelled: oneshot::Receiver<()>) -> Option<NameSearchResult>;
        fn create_dir<'a>(&'a self, path: &'a str) -> ();
        fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> ();
        fn environment_variable<'a>(&'a self, name: &'a str) -> Option<String>;
        fn compress<'a>(&'a self, directory: &'a str, names: &'a [String], archive: &'a str) -> ();
        fn extract_archive<'a>(&'a self, directory: &'a str, archive: &'a str) -> ();
        fn read_packed<'a>(&'a self, root: &'a str, members: &'a [String]) -> PackedRead;
        fn write_packed<'a>(&'a self, base: &'a str, roots: &'a [String], keep: PackedKeep) -> PackedWrite;
        fn remove_file<'a>(&'a self, path: &'a str) -> ();
        fn remove_dir<'a>(&'a self, path: &'a str) -> ();
        fn set_permissions<'a>(&'a self, path: &'a str, mode: u32) -> ();
        fn set_metadata<'a>(&'a self, path: &'a str, change: KeptMetadata) -> ();
        fn set_ownership<'a>(&'a self, path: &'a str, uid: Option<u32>, gid: Option<u32>) -> ();
        fn publish_transfer<'a>(&'a self, from: &'a str, to: &'a str, overwrite: bool) -> ();
    }

    forward_fs_handle! {
        fn open_read_at<'a>(&'a self, path: &'a str, offset: u64) -> FileReader;
        fn open_write_at<'a>(&'a self, path: &'a str, offset: u64) -> FileWriter;
        fn create_write<'a>(&'a self, path: &'a str) -> FileWriter;
        fn create_new<'a>(&'a self, path: &'a str, private: bool) -> FileWriter;
        fn create_new_sized<'a>(&'a self, path: &'a str, private: bool, size: u64) -> FileWriter;
        fn create_write_sized<'a>(&'a self, path: &'a str, size: u64) -> FileWriter;
    }
}

/// An open file plus the session it was opened on, kept open for as long as
/// the file is.
struct WithSession<F> {
    file: F,
    _fs: Arc<dyn RemoteFs>,
}

crate::delegate_async_read!(WithSession<FileReader>, file);
crate::delegate_async_write!(WithSession<FileWriter>, file);
