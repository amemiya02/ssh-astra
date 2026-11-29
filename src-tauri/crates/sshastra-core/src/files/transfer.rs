//! The TransferQueue: copies of files and (recursively) folders between
//! the local disk ([`LocalFs`]) and a Host ([`RemoteFs`]), or between two Hosts.
//!
//! Each [`Transfer`] is one item the user dropped or picked. At most
//! [`TransferQueue::set_concurrency`] transfers run at once (the rest wait,
//! in line; [`TransferQueue::move_queued`] reorders the line). Inside a folder's transfer, up to that many of its files copy
//! at once, fewer when the server limits open handles. Every byte they move
//! draws on one shared speed limit ([`TransferQueue::set_speed_limit`]).
//! Every change goes to the listener as a whole [`Transfer`]; byte progress
//! is throttled to one update per transfer every [`PROGRESS_INTERVAL`].

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::future::Future;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use futures_util::stream::{FuturesUnordered, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{oneshot, watch};

use super::staged_write::{OpenedWrite, Partial, Side, StageLease, StageSlots, StagedWrite};
use super::{
    compare, join, numbered_name, Comparison, ExcludeRules, FileEntry, FileKind, FileStat, FsError,
    FsResult, LocalFs, RemoteFs, DEFAULT_UPLOAD_EXCLUDE,
};
use crate::{
    hosts::HostId,
    ssh::{BoxFuture, ConnectionAvailability},
};

mod packed;
mod speed_limit;

use speed_limit::SpeedLimit;

/// The most often a running transfer reports its byte progress.
pub const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

/// How long a running transfer may go without moving anything before it is
/// [`TransferState::Stalled`]. Waiting for an answer, for another
/// transfer's question or for the Host to unpack an archive does not count.
pub const STALL_AFTER: Duration = Duration::from_secs(30);

/// How many numbered names a kept-both copy tries before giving up.
const MAX_NUMBERED_NAMES: u32 = 1000;

/// Bytes read and written per step of a copy.
const CHUNK: usize = 256 * 1024;

/// Open handles a server's limit keeps free for other users of the session
/// (remote edits, the overwrite rename session) when files copy at once.
const HANDLE_RESERVE: usize = 4;

/// Opens the remote side of a transfer. Called at the start of every attempt
/// (so a retry after a dropped Connection gets a fresh session).
pub type OpenRemote =
    Arc<dyn Fn() -> BoxFuture<'static, FsResult<Arc<dyn RemoteFs>>> + Send + Sync>;

/// The `transfers` settings section.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TransferSettings {
    /// How many transfers run at once.
    pub concurrency: u32,
    /// Prevent automatic system sleep while transfers are running.
    pub prevent_sleep: bool,
    /// Move a folder with many files as one archive stream when the Host
    /// allows it ([`FsCapabilities::packed`](super::FsCapabilities::packed)).
    pub pack_folders: bool,
    /// Give each copied file its source's modification time and permissions.
    pub keep_metadata: bool,
    /// Skip a file whose destination has the same size and modification
    /// time ([`compare`](super::compare)) instead of asking about it.
    pub skip_identical: bool,
    /// What to do with a file that already exists at the destination
    /// without asking.
    pub conflict_answer: ConflictDefault,
    /// The most bytes per second all running transfers move together; 0 is
    /// no limit.
    pub speed_limit: u64,
    /// Patterns of entries a folder upload skips ([`ExcludeRules`]).
    pub upload_exclude: Vec<String>,
}

impl Default for TransferSettings {
    fn default() -> Self {
        Self {
            concurrency: 3,
            prevent_sleep: true,
            pack_folders: true,
            keep_metadata: true,
            skip_identical: true,
            conflict_answer: ConflictDefault::Ask,
            speed_limit: 0,
            upload_exclude: DEFAULT_UPLOAD_EXCLUDE
                .iter()
                .map(|pattern| (*pattern).to_owned())
                .collect(),
        }
    }
}

impl TransferSettings {
    pub const SECTION: &'static str = "transfers";
    pub const MAX_CONCURRENCY: u32 = 10;

    /// [`Self::concurrency`], within `1..=MAX_CONCURRENCY`.
    pub fn concurrency(&self) -> usize {
        self.concurrency.clamp(1, Self::MAX_CONCURRENCY) as usize
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct TransferId(u64);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TransferDirection {
    Upload,
    Download,
    Copy,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TransferState {
    /// Waiting for a free slot.
    Queued,
    /// Walking a folder to find its files and their sizes, `files` found so far.
    Calculating {
        files: u64,
    },
    Running,
    /// Running, but nothing has moved for [`STALL_AFTER`]. Bytes moving again
    /// make it [`Running`](Self::Running) again; [`TransferQueue::retry`]
    /// starts it over from its staged bytes.
    Stalled,
    /// Stopped at a resumable point and waiting for the user to continue it.
    Paused,
    /// Waiting until [`TransferQueue::answer`] says what to do with `path`,
    /// which already exists at the destination: the file to copy is
    /// `source`, the one there `destination`.
    Conflict {
        path: String,
        source: ConflictSide,
        destination: ConflictSide,
    },
    Done,
    Failed {
        message: String,
    },
    Cancelled,
}

impl TransferState {
    fn is_finished(&self) -> bool {
        matches!(self, Self::Done | Self::Failed { .. } | Self::Cancelled)
    }

    /// An attempt is under way (it may be asking a question).
    fn is_attempting(&self) -> bool {
        matches!(
            self,
            Self::Calculating { .. } | Self::Running | Self::Stalled | Self::Conflict { .. }
        )
    }
}

/// A Host's identity and display label at the time of a transfer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransferHost {
    pub id: HostId,
    pub name: String,
    #[serde(default)]
    pub temporary: bool,
    /// The elevated File panel session the transfer runs on (ADR 0005); its
    /// row is marked, and no standing answer overwrites a file through it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub elevated_fs: Option<super::FsId>,
}

/// The live filesystem opener for a Host-to-Host transfer endpoint.
#[derive(Clone)]
pub struct RemoteTransfer {
    pub host: TransferHost,
    pub open: OpenRemote,
}

/// One transfer as the transfer panel shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Transfer {
    pub id: TransferId,
    pub direction: TransferDirection,
    /// The file or folder name.
    pub name: String,
    /// Where it comes from and goes to (the copy's own path, not its parent).
    pub source: String,
    pub target: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_host: Option<TransferHost>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_host: Option<TransferHost>,
    pub state: TransferState,
    /// Where a queued transfer stands in line: a lower one starts first.
    /// `None` unless [`TransferState::Queued`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue_order: Option<i64>,
    /// The caller owns a private temporary source that is released on completion.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub private_source: bool,
    /// At least one existing file in this transfer was written in place.
    pub unprotected: bool,
    /// Totals are 0 until the source has been walked.
    pub bytes_done: u64,
    pub bytes_total: u64,
    pub files_done: u64,
    pub files_total: u64,
    /// Entries of an uploaded folder its exclude patterns skipped (an
    /// excluded folder counts once, whatever it holds).
    #[serde(skip_serializing_if = "is_zero")]
    pub excluded: u64,
}

fn is_zero(n: &u64) -> bool {
    *n == 0
}

impl Transfer {
    /// Whether it writes through an elevated session.
    fn writes_elevated(&self) -> bool {
        self.target_host
            .as_ref()
            .is_some_and(|host| host.elevated_fs.is_some())
    }
}

/// Where [`TransferQueue::move_queued`] moves a queued transfer in line.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QueueMove {
    First,
    Last,
    Up,
    Down,
}

/// What to do once every transfer is finished ([`TransferQueue::set_after_queue`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AfterQueue {
    /// Post a desktop notification.
    Notify,
    /// Quit the app (after a countdown the user can cancel).
    Quit,
}

/// The queued transfers in the order they start, each with its
/// [`Transfer::queue_order`].
#[derive(Default)]
struct Line {
    queued: VecDeque<(TransferId, i64)>,
    /// The order the last transfer put first got.
    front: i64,
    /// The order the last transfer put last got.
    back: i64,
}

impl Line {
    fn push_back(&mut self, id: TransferId) -> i64 {
        self.back += 1;
        self.queued.push_back((id, self.back));
        self.back
    }

    fn push_front(&mut self, id: TransferId) -> i64 {
        self.front -= 1;
        self.queued.push_front((id, self.front));
        self.front
    }

    fn pop_front(&mut self) -> Option<TransferId> {
        self.queued.pop_front().map(|(id, _)| id)
    }

    fn remove(&mut self, id: TransferId) {
        self.queued.retain(|(queued, _)| *queued != id);
    }

    /// Moves queued `id`; returns each transfer whose order changed, with
    /// its new order. Nothing moves past either end.
    fn shift(&mut self, id: TransferId, to: QueueMove) -> Vec<(TransferId, i64)> {
        let Some(at) = self.queued.iter().position(|(queued, _)| *queued == id) else {
            return Vec::new();
        };
        let last = self.queued.len() - 1;
        match to {
            QueueMove::First if at > 0 => {
                self.queued.remove(at);
                vec![(id, self.push_front(id))]
            }
            QueueMove::Last if at < last => {
                self.queued.remove(at);
                vec![(id, self.push_back(id))]
            }
            QueueMove::Up if at > 0 => self.swap(at - 1, at),
            QueueMove::Down if at < last => self.swap(at, at + 1),
            _ => Vec::new(),
        }
    }

    /// Swaps the transfers at `a` and `b`, which keep the orders of their places.
    fn swap(&mut self, a: usize, b: usize) -> Vec<(TransferId, i64)> {
        let (first, second) = (self.queued[a], self.queued[b]);
        self.queued[a] = (second.0, first.1);
        self.queued[b] = (first.0, second.1);
        vec![self.queued[a], self.queued[b]]
    }
}

/// One file of a conflict as the question shows it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictSide {
    pub size: u64,
    /// Seconds since the Unix epoch, when known.
    pub modified: Option<u64>,
}

impl From<&FileStat> for ConflictSide {
    fn from(stat: &FileStat) -> Self {
        Self {
            size: stat.size,
            modified: stat.modified,
        }
    }
}

/// What to do with a file that already exists at the destination.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConflictAction {
    Overwrite,
    Skip,
    /// Copy the file beside the existing one, under the first free name
    /// `name (1).ext`, `name (2).ext`, ...
    KeepBoth,
    /// Overwrite only a file whose modification time is older than its
    /// source's; skip it otherwise, also when either time is unknown.
    OverwriteIfNewer,
}

/// The answer to a conflict question: an action for this file, or (the
/// `All` answers) for every later conflict of the same batch
/// ([`TransferQueue::batch`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConflictAnswer {
    Overwrite,
    Skip,
    KeepBoth,
    OverwriteIfNewer,
    OverwriteAll,
    SkipAll,
    KeepBothAll,
    OverwriteIfNewerAll,
}

impl ConflictAnswer {
    pub fn action(self) -> ConflictAction {
        match self {
            Self::Overwrite | Self::OverwriteAll => ConflictAction::Overwrite,
            Self::Skip | Self::SkipAll => ConflictAction::Skip,
            Self::KeepBoth | Self::KeepBothAll => ConflictAction::KeepBoth,
            Self::OverwriteIfNewer | Self::OverwriteIfNewerAll => ConflictAction::OverwriteIfNewer,
        }
    }

    /// Whether it answers every later conflict of the batch too.
    pub fn for_all(self) -> bool {
        matches!(
            self,
            Self::OverwriteAll | Self::SkipAll | Self::KeepBothAll | Self::OverwriteIfNewerAll
        )
    }
}

/// [`TransferSettings::conflict_answer`]: ask (the default), or settle every
/// conflict with one action. A value it does not know reads as `Ask`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ConflictDefault {
    #[default]
    Ask,
    Overwrite,
    Skip,
    KeepBoth,
    OverwriteIfNewer,
}

impl ConflictDefault {
    /// The action that settles conflicts without asking, if any.
    pub fn action(self) -> Option<ConflictAction> {
        match self {
            Self::Ask => None,
            Self::Overwrite => Some(ConflictAction::Overwrite),
            Self::Skip => Some(ConflictAction::Skip),
            Self::KeepBoth => Some(ConflictAction::KeepBoth),
            Self::OverwriteIfNewer => Some(ConflictAction::OverwriteIfNewer),
        }
    }
}

impl<'de> Deserialize<'de> for ConflictDefault {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(deserializer)?;
        Ok(match value.as_str() {
            Some("overwrite") => Self::Overwrite,
            Some("skip") => Self::Skip,
            Some("keepBoth") => Self::KeepBoth,
            Some("overwriteIfNewer") => Self::OverwriteIfNewer,
            _ => Self::Ask,
        })
    }
}

/// What a conflict comes to for one file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Resolution {
    Overwrite,
    Skip,
    KeepBoth,
}

/// What `action` does with `destination`, which `source` would replace.
fn resolve(action: ConflictAction, source: &FileStat, destination: &FileStat) -> Resolution {
    match action {
        ConflictAction::Overwrite => Resolution::Overwrite,
        ConflictAction::Skip => Resolution::Skip,
        ConflictAction::KeepBoth => Resolution::KeepBoth,
        ConflictAction::OverwriteIfNewer => match (source.modified, destination.modified) {
            (Some(source), Some(destination)) if source > destination => Resolution::Overwrite,
            _ => Resolution::Skip,
        },
    }
}

type Listener = dyn Fn(&Transfer) + Send + Sync;

/// Runs transfers; see the module docs. [`upload`](Self::upload),
/// [`download`](Self::download), and the other enqueue methods must be
/// called on a Tokio runtime, which runs every transfer. Other methods may
/// be called anywhere.
#[derive(Clone)]
pub struct TransferQueue {
    inner: Arc<Inner>,
    /// The batch this handle's enqueues join ([`Self::batch`]); `None`: each
    /// enqueue is a batch of its own.
    batch: Option<u64>,
    /// The answer this handle's transfers give every conflict
    /// ([`Self::batch_answering`]).
    standing: Option<ConflictAction>,
}

struct Inner {
    local: Arc<dyn LocalFs>,
    listener: Box<Listener>,
    state: Mutex<State>,
    /// Held while a conflict question is open, so the user gets one at a time.
    asking: tokio::sync::Mutex<()>,
    stages: StageSlots,
    /// [`TransferSettings::speed_limit`], shared by every running transfer.
    limit: SpeedLimit,
    /// The runtime of the latest enqueue call.
    runtime: Mutex<Option<tokio::runtime::Handle>>,
    /// Hears the [`AfterQueue`] action once it is due ([`TransferQueue::on_after_queue`]).
    after_queue: Mutex<Option<Box<AfterQueueListener>>>,
}

type AfterQueueListener = dyn Fn(AfterQueue) + Send + Sync;

struct State {
    next_id: u64,
    concurrency: usize,
    running: usize,
    pending: Line,
    /// [`TransferQueue::set_after_queue`]: taken once every transfer is finished.
    after_queue: Option<AfterQueue>,
    entries: BTreeMap<TransferId, Entry>,
    connections: HashMap<HostId, ConnectionAvailability>,
    /// The last batch handed out.
    next_batch: u64,
    /// The action an `All` answer gave each batch, until every transfer of
    /// that batch is finished.
    answer_all: HashMap<u64, ConflictAction>,
    /// [`TransferSettings::conflict_answer`].
    conflict_default: Option<ConflictAction>,
    events: VecDeque<Transfer>,
    publishing: bool,
    /// Counts attempts started, so a folder listing can tell whether another
    /// transfer may have written into it since.
    starts: u64,
    /// [`TransferSettings::pack_folders`].
    pack_folders: bool,
    /// [`TransferSettings::keep_metadata`].
    keep_metadata: bool,
    /// [`TransferSettings::skip_identical`].
    skip_identical: bool,
    /// [`TransferSettings::upload_exclude`].
    upload_exclude: ExcludeRules,
}

struct Entry {
    info: Transfer,
    job: Job,
    /// The batch it was queued in ([`TransferQueue::batch`]).
    batch: u64,
    /// [`TransferQueue::batch_answering`]'s answer to every conflict.
    standing: Option<ConflictAction>,
    /// Files (relative paths) finished in earlier attempts; a retry skips them.
    done: HashSet<String>,
    completed_bytes: u64,
    /// Bytes of each file being copied now, by relative path.
    active: HashMap<String, u64>,
    partials: Vec<StageLease>,
    control: Option<watch::Sender<Control>>,
    answer: Option<oneshot::Sender<ConflictAnswer>>,
    last_progress: Option<Instant>,
    auto_retry: AutoRetry,
    completion: Option<oneshot::Sender<FsResult<()>>>,
    /// Conflicts this attempt already settled, by relative path: overwrite
    /// or keep both.
    answers: HashMap<String, Resolution>,
    /// An attempt tried to move this transfer as one archive; later
    /// attempts copy file by file.
    packed_tried: bool,
    /// When the running attempt last moved anything.
    activity: tokio::time::Instant,
    /// Waits under way that move nothing and are no stall ([`Inner::quiet`]).
    quiet: usize,
    /// When the walk last reported the files it found.
    last_found: Option<tokio::time::Instant>,
}

impl Entry {
    /// Notes that the attempt moved; a stalled one runs again. Returns
    /// whether that changed its state.
    fn touch(&mut self) -> bool {
        self.activity = tokio::time::Instant::now();
        if self.info.state == TransferState::Stalled {
            self.info.state = TransferState::Running;
            return true;
        }
        false
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum AutoRetry {
    Available,
    Waiting,
    Used,
}

#[derive(Clone)]
struct Job {
    direction: TransferDirection,
    name: String,
    source: Location,
    target: Location,
    private: bool,
}

#[derive(Clone)]
enum Location {
    Local(PathBuf),
    Remote {
        path: String,
        open: OpenRemote,
        host: Option<TransferHost>,
    },
}

impl Location {
    fn display(&self) -> String {
        match self {
            Self::Local(path) => path.display().to_string(),
            Self::Remote { path, .. } => path.clone(),
        }
    }

    fn host(&self) -> Option<&TransferHost> {
        match self {
            Self::Local(_) => None,
            Self::Remote { host, .. } => host.as_ref(),
        }
    }

    fn host_id(&self) -> Option<&HostId> {
        self.host().map(|host| &host.id)
    }

    fn opener(&self) -> Option<&OpenRemote> {
        match self {
            Self::Local(_) => None,
            Self::Remote { open, .. } => Some(open),
        }
    }

    fn is_absolute_remote_path(&self) -> bool {
        matches!(self, Self::Remote { path, .. } if path.starts_with('/') && !path.contains('\0'))
    }

    async fn open(&self, local: &Arc<dyn LocalFs>) -> FsResult<Side> {
        match self {
            Self::Local(path) => Ok(Side::Local(local.clone(), path.clone())),
            Self::Remote { path, open, .. } => Ok(Side::Remote(
                open().await?,
                path.clone(),
                self.host_id().cloned(),
            )),
        }
    }
}

impl Job {
    fn hosts(&self) -> impl Iterator<Item = &HostId> {
        [self.source.host_id(), self.target.host_id()]
            .into_iter()
            .flatten()
    }
}

impl State {
    fn queue_recovered(&mut self, id: TransferId) {
        let entry = self.entries.get_mut(&id).expect("a transfer is listed");
        if entry.auto_retry == AutoRetry::Waiting
            && entry
                .job
                .hosts()
                .all(|host| self.connections.get(host).is_some_and(|live| live()))
        {
            entry.auto_retry = AutoRetry::Used;
            self.requeue(id);
        }
    }

    /// Forgets `batch`'s answer to all once every transfer of it is finished.
    fn release_batch(&mut self, batch: u64) {
        if self
            .entries
            .values()
            .all(|entry| entry.batch != batch || entry.info.state.is_finished())
        {
            self.answer_all.remove(&batch);
        }
    }

    fn requeue(&mut self, id: TransferId) {
        let entry = self.entries.get_mut(&id).expect("a transfer is listed");
        entry.info.state = TransferState::Queued;
        entry.info.queue_order = Some(self.pending.push_back(id));
        self.events.push_back(entry.info.clone());
    }

    /// Takes the transfer out of line.
    fn unqueue(&mut self, id: TransferId) {
        self.pending.remove(id);
        if let Some(entry) = self.entries.get_mut(&id) {
            entry.info.queue_order = None;
        }
    }

    /// Whether every transfer is finished (none waiting to retry, either).
    fn all_finished(&self) -> bool {
        self.entries
            .values()
            .all(|entry| entry.info.state.is_finished() && entry.auto_retry != AutoRetry::Waiting)
    }

    /// The [`AfterQueue`] action, taken if it is due now.
    fn take_after_queue(&mut self) -> Option<AfterQueue> {
        if self.after_queue.is_some() && self.all_finished() {
            self.after_queue.take()
        } else {
            None
        }
    }
}

impl TransferQueue {
    /// A queue running [`TransferSettings::default`]'s number of transfers at
    /// once, telling `listener` about every change.
    pub fn new(
        local: Arc<dyn LocalFs>,
        listener: impl Fn(&Transfer) + Send + Sync + 'static,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                local,
                listener: Box::new(listener),
                state: Mutex::new(State {
                    next_id: 0,
                    concurrency: TransferSettings::default().concurrency(),
                    running: 0,
                    pending: Line::default(),
                    after_queue: None,
                    entries: BTreeMap::new(),
                    connections: HashMap::new(),
                    next_batch: 0,
                    answer_all: HashMap::new(),
                    conflict_default: TransferSettings::default().conflict_answer.action(),
                    events: VecDeque::new(),
                    publishing: false,
                    starts: 0,
                    pack_folders: TransferSettings::default().pack_folders,
                    keep_metadata: TransferSettings::default().keep_metadata,
                    skip_identical: TransferSettings::default().skip_identical,
                    upload_exclude: ExcludeRules::new(&TransferSettings::default().upload_exclude),
                }),
                asking: tokio::sync::Mutex::new(()),
                stages: StageSlots::default(),
                limit: SpeedLimit::new(),
                runtime: Mutex::new(None),
                after_queue: Mutex::new(None),
            }),
            batch: None,
            standing: None,
        }
    }

    /// A handle to this queue whose enqueues all join one new batch: the
    /// files and folders of one drop or pick. An `All` answer to a conflict
    /// holds for the rest of its batch only.
    pub fn batch(&self) -> Self {
        let mut st = self.inner.lock();
        st.next_batch += 1;
        Self {
            inner: Arc::clone(&self.inner),
            batch: Some(st.next_batch),
            standing: None,
        }
    }

    /// A new batch ([`Self::batch`]) whose transfers settle every conflict
    /// with `action`, before [`TransferSettings::conflict_answer`] and
    /// without asking: a sync, whose user already chose what wins. Through
    /// an elevated session an overwrite is still asked about.
    pub fn batch_answering(&self, action: ConflictAction) -> Self {
        Self {
            standing: Some(action),
            ..self.batch()
        }
    }

    /// Moves queued transfer `id` in line; a transfer not queued stays put.
    pub fn move_queued(&self, id: TransferId, to: QueueMove) {
        let mut st = self.inner.lock();
        let moved = st.pending.shift(id, to);
        for (id, order) in moved {
            let entry = st
                .entries
                .get_mut(&id)
                .expect("a queued transfer is listed");
            entry.info.queue_order = Some(order);
            let snapshot = entry.info.clone();
            st.events.push_back(snapshot);
        }
        drop(st);
        self.inner.publish();
    }

    /// Sets what to do once every transfer is finished, one time: the
    /// action is cleared when it is handed to [`Self::on_after_queue`].
    /// With every transfer already finished there is nothing to wait for
    /// and nothing is set. Returns the action now set.
    pub fn set_after_queue(&self, action: Option<AfterQueue>) -> Option<AfterQueue> {
        let mut st = self.inner.lock();
        st.after_queue = action.filter(|_| !st.all_finished());
        st.after_queue
    }

    /// The action [`Self::set_after_queue`] set, until it is due.
    pub fn after_queue(&self) -> Option<AfterQueue> {
        self.inner.lock().after_queue
    }

    /// Hands `run` the [`AfterQueue`] action once it is due (after the
    /// listener heard the last transfer finish).
    pub fn on_after_queue(&self, run: impl Fn(AfterQueue) + Send + Sync + 'static) {
        *self
            .inner
            .after_queue
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some(Box::new(run));
    }

    /// Settles every conflict with `action` instead of asking; `None` asks.
    pub fn set_conflict_default(&self, action: Option<ConflictAction>) {
        self.inner.lock().conflict_default = action;
    }

    /// How many transfers may run at once (at least 1). Raising it starts
    /// waiting ones; lowering it lets running ones finish.
    pub fn set_concurrency(&self, n: usize) {
        self.inner.lock().concurrency = n.max(1);
        self.inner.pump();
    }

    /// The most bytes per second all running transfers move together; 0 is
    /// no limit. Applies to running transfers at once.
    pub fn set_speed_limit(&self, bytes_per_second: u64) {
        self.inner.limit.set(bytes_per_second);
    }

    /// Whether a folder with many files may move as one archive stream.
    pub fn set_pack_folders(&self, on: bool) {
        self.inner.lock().pack_folders = on;
    }

    /// Whether copied files get their source's modification time and
    /// permissions. Applies to files that start copying afterwards.
    pub fn set_keep_metadata(&self, on: bool) {
        self.inner.lock().keep_metadata = on;
    }

    /// Whether a destination file the same as its source is skipped without asking.
    pub fn set_skip_identical(&self, on: bool) {
        self.inner.lock().skip_identical = on;
    }

    /// The patterns of entries a folder upload skips ([`ExcludeRules`]).
    /// Applies to uploads whose walk starts afterwards.
    pub fn set_upload_exclude(&self, patterns: &[String]) {
        self.inner.lock().upload_exclude = ExcludeRules::new(patterns);
    }

    /// The exclude patterns uploads follow now; a folder comparison follows
    /// them too.
    pub fn upload_exclude(&self) -> ExcludeRules {
        self.inner.lock().upload_exclude.clone()
    }

    /// Queues copying the local file or folder `local` into the remote
    /// directory `remote_dir`.
    pub fn upload(&self, open: OpenRemote, local: PathBuf, remote_dir: String) -> TransferId {
        self.enqueue(Self::upload_job(None, open, local, remote_dir, false), None)
    }

    /// Queues an upload that can resume once when this Host reconnects.
    pub fn upload_to(
        &self,
        RemoteTransfer { host, open }: RemoteTransfer,
        local: PathBuf,
        remote_dir: String,
    ) -> TransferId {
        self.enqueue(
            Self::upload_job(Some(host), open, local, remote_dir, false),
            None,
        )
    }

    /// Queues a private, exclusive upload and reports publication to its caller.
    /// The caller owns the temporary source and must keep it until completion.
    /// Retry requires a fresh request so an old source cannot be sent later.
    pub fn upload_private_file(
        &self,
        RemoteTransfer { host, open }: RemoteTransfer,
        local: PathBuf,
        remote_dir: String,
    ) -> (TransferId, oneshot::Receiver<FsResult<()>>) {
        let (complete, result) = oneshot::channel();
        let job = Self::upload_job(Some(host), open, local, remote_dir, true);
        (self.enqueue(job, Some(complete)), result)
    }

    fn upload_job(
        host: Option<TransferHost>,
        open: OpenRemote,
        local: PathBuf,
        remote_dir: String,
        private: bool,
    ) -> Job {
        let name = local
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| local.display().to_string());
        let path = join(&remote_dir, &name);
        Job {
            direction: TransferDirection::Upload,
            name,
            source: Location::Local(local),
            target: Location::Remote { path, open, host },
            private,
        }
    }

    /// Queues copying the remote file or folder `remote` into the local
    /// directory `local_dir`.
    pub fn download(&self, open: OpenRemote, remote: String, local_dir: PathBuf) -> TransferId {
        self.enqueue_download(None, open, remote, local_dir)
    }

    /// Queues a download that can resume once when this Host reconnects.
    pub fn download_from(
        &self,
        RemoteTransfer { host, open }: RemoteTransfer,
        remote: String,
        local_dir: PathBuf,
    ) -> TransferId {
        self.enqueue_download(Some(host), open, remote, local_dir)
    }

    fn enqueue_download(
        &self,
        host: Option<TransferHost>,
        open: OpenRemote,
        remote: String,
        local_dir: PathBuf,
    ) -> TransferId {
        let name = remote_name(&remote).to_owned();
        let local = local_dir.join(&name);
        self.enqueue(
            Job {
                direction: TransferDirection::Download,
                name,
                source: Location::Remote {
                    path: remote,
                    open,
                    host,
                },
                target: Location::Local(local),
                private: false,
            },
            None,
        )
    }

    /// Queues copying an absolute path into a directory on another Host.
    /// Bytes stream through this process using the two live Connections.
    pub fn copy_remote(
        &self,
        source: RemoteTransfer,
        source_path: String,
        target: RemoteTransfer,
        target_dir: String,
    ) -> TransferId {
        let name = remote_name(&source_path).to_owned();
        let path = if target_dir.is_empty() {
            name.clone()
        } else {
            join(&target_dir, &name)
        };
        self.enqueue(
            Job {
                direction: TransferDirection::Copy,
                name,
                source: Location::Remote {
                    path: source_path,
                    open: source.open,
                    host: Some(source.host),
                },
                target: Location::Remote {
                    path,
                    open: target.open,
                    host: Some(target.host),
                },
                private: false,
            },
            None,
        )
    }

    /// Records a newly established Connection and wakes eligible transfers.
    /// A Host-to-Host transfer needs both Connections when it retries.
    pub fn connection_restored(&self, host: &HostId, live: ConnectionAvailability) {
        let mut st = self.inner.lock();
        if !live() {
            return;
        }
        st.connections.insert(host.clone(), live);
        let waiting: Vec<_> = st
            .entries
            .iter()
            .filter(|(_, entry)| {
                entry.auto_retry == AutoRetry::Waiting && entry.job.hosts().any(|id| id == host)
            })
            .map(|(id, _)| *id)
            .collect();
        for id in waiting {
            st.queue_recovered(id);
        }
        drop(st);
        self.inner.publish();
        self.inner.pump();
    }

    /// Cancels the transfer and discards its incomplete staging files.
    /// What it already copied stays.
    pub fn cancel(&self, id: TransferId) {
        let mut st = self.inner.lock();
        let Some(entry) = st.entries.get_mut(&id) else {
            return;
        };
        match entry.info.state {
            TransferState::Queued | TransferState::Paused | TransferState::Failed { .. } => {
                entry.info.state = TransferState::Cancelled;
                if let Some(completion) = entry.completion.take() {
                    let _ = completion.send(Err(FsError::Io("transfer cancelled".into())));
                }
                if entry.auto_retry == AutoRetry::Waiting {
                    entry.auto_retry = AutoRetry::Used;
                }
                let partials = std::mem::take(&mut entry.partials);
                let batch = entry.batch;
                st.unqueue(id);
                let snapshot = st.entries[&id].info.clone();
                st.events.push_back(snapshot);
                st.release_batch(batch);
                let after = st.take_after_queue();
                drop(st);
                self.inner.schedule_cleanup(partials);
                self.inner.publish();
                self.inner.run_after_queue(after);
            }
            ref state if state.is_attempting() => {
                if let Some(control) = &entry.control {
                    control.send_replace(Control::Cancel);
                }
            }
            _ => {}
        }
    }

    /// Stops this transfer, keeping staged bytes for a later resume.
    /// A running attempt releases its slot once its writes have settled.
    pub fn pause(&self, id: TransferId) {
        let mut st = self.inner.lock();
        let Some(entry) = st.entries.get_mut(&id) else {
            return;
        };
        match entry.info.state {
            TransferState::Queued => {
                entry.info.state = TransferState::Paused;
                st.unqueue(id);
                let snapshot = st.entries[&id].info.clone();
                st.events.push_back(snapshot);
                drop(st);
                self.inner.publish();
            }
            ref state if state.is_attempting() => {
                if let Some(control) = &entry.control {
                    control.send_if_modified(|request| {
                        if *request != Control::Run {
                            return false;
                        }
                        *request = Control::Pause;
                        true
                    });
                }
            }
            _ => {}
        }
    }

    /// Queues a paused transfer to continue from its staged bytes.
    pub fn resume(&self, id: TransferId) {
        self.requeue(id, |entry| {
            matches!(entry.info.state, TransferState::Paused)
        });
    }

    /// Queues a failed or cancelled transfer again. Files it already copied
    /// are not copied again. A stalled transfer stops as a pause stops it
    /// and is queued again first in line, to continue from its staged bytes.
    pub fn retry(&self, id: TransferId) {
        {
            let st = self.inner.lock();
            let Some(entry) = st.entries.get(&id) else {
                return;
            };
            if entry.info.state == TransferState::Stalled {
                if let (Some(control), false) = (&entry.control, entry.job.private) {
                    control.send_if_modified(|request| {
                        if *request != Control::Run {
                            return false;
                        }
                        *request = Control::Restart;
                        true
                    });
                }
                return;
            }
        }
        self.requeue(id, |entry| {
            !entry.job.private
                && matches!(
                    entry.info.state,
                    TransferState::Failed { .. } | TransferState::Cancelled
                )
        });
    }

    fn requeue(&self, id: TransferId, can_requeue: impl FnOnce(&Entry) -> bool) {
        let mut st = self.inner.lock();
        let Some(entry) = st.entries.get_mut(&id) else {
            return;
        };
        if !can_requeue(entry) {
            return;
        }
        if entry.auto_retry == AutoRetry::Waiting {
            entry.auto_retry = AutoRetry::Used;
        }
        st.requeue(id);
        drop(st);
        self.inner.publish();
        self.inner.pump();
    }

    /// Answers transfer `id`'s open conflict question.
    pub fn answer(&self, id: TransferId, answer: ConflictAnswer) {
        {
            let mut st = self.inner.lock();
            let Some(entry) = st.entries.get_mut(&id) else {
                return;
            };
            if entry
                .control
                .as_ref()
                .is_some_and(|control| *control.borrow() != Control::Run)
            {
                return;
            }
            let Some(sender) = entry.answer.take() else {
                return;
            };
            let _ = sender.send(answer);
            entry.info.state = TransferState::Running;
            entry.touch();
            let snapshot = entry.info.clone();
            if answer.for_all() {
                let batch = entry.batch;
                st.answer_all.insert(batch, answer.action());
            }
            st.events.push_back(snapshot);
        }
        self.inner.publish();
    }

    /// Forgets finished transfers among `ids` and schedules cleanup of
    /// their incomplete staging files. Active transfers are left alone.
    pub fn remove(&self, ids: &[TransferId]) {
        let mut st = self.inner.lock();
        let mut partials = Vec::new();
        for id in ids {
            if st
                .entries
                .get(id)
                .is_some_and(|e| e.info.state.is_finished())
            {
                let entry = st
                    .entries
                    .remove(id)
                    .expect("a finished transfer is listed");
                partials.extend(entry.partials);
            }
        }
        drop(st);
        self.inner.schedule_cleanup(partials);
    }

    /// Every transfer, oldest first.
    pub fn list(&self) -> Vec<Transfer> {
        self.inner
            .lock()
            .entries
            .values()
            .map(|e| e.info.clone())
            .collect()
    }

    /// The native filesystem path of a completed download still in the queue.
    pub fn completed_download_path(&self, id: TransferId) -> Option<PathBuf> {
        let state = self.inner.lock();
        let entry = state.entries.get(&id)?;
        match (entry.info.direction, &entry.info.state, &entry.job.target) {
            (TransferDirection::Download, TransferState::Done, Location::Local(path)) => {
                Some(path.clone())
            }
            _ => None,
        }
    }

    fn enqueue(&self, job: Job, completion: Option<oneshot::Sender<FsResult<()>>>) -> TransferId {
        *self.inner.runtime.lock().unwrap_or_else(|p| p.into_inner()) =
            Some(tokio::runtime::Handle::current());
        let mut st = self.inner.lock();
        st.next_id += 1;
        let id = TransferId(st.next_id);
        let batch = self.batch.unwrap_or_else(|| {
            st.next_batch += 1;
            st.next_batch
        });
        let info = Transfer {
            id,
            direction: job.direction,
            name: job.name.clone(),
            source: job.source.display(),
            target: job.target.display(),
            source_host: job.source.host().cloned(),
            target_host: job.target.host().cloned(),
            state: TransferState::Queued,
            queue_order: None,
            private_source: job.private,
            unprotected: false,
            bytes_done: 0,
            bytes_total: 0,
            files_done: 0,
            files_total: 0,
            excluded: 0,
        };
        st.entries.insert(
            id,
            Entry {
                info: info.clone(),
                auto_retry: if job.private {
                    AutoRetry::Used
                } else {
                    AutoRetry::Available
                },
                job,
                batch,
                standing: self.standing,
                done: HashSet::new(),
                completed_bytes: 0,
                active: HashMap::new(),
                partials: Vec::new(),
                control: None,
                answer: None,
                last_progress: None,
                completion,
                answers: HashMap::new(),
                packed_tried: false,
                activity: tokio::time::Instant::now(),
                quiet: 0,
                last_found: None,
            },
        );
        st.requeue(id);
        drop(st);
        self.inner.publish();
        self.inner.pump();
        id
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Control {
    Run,
    Pause,
    /// Stop as a pause does, then queue again ([`TransferQueue::retry`] of
    /// a stalled transfer).
    Restart,
    Cancel,
}

impl Control {
    fn check(self) -> Result<(), Stop> {
        match self {
            Self::Run => Ok(()),
            Self::Pause | Self::Restart => Err(Stop::Paused),
            Self::Cancel => Err(Stop::Cancelled),
        }
    }
}

/// Why an attempt stopped early.
enum Stop {
    Paused,
    /// Paused to start again at once; only [`Inner::finish`] sees it.
    Restart,
    Cancelled,
    Failed(FsError),
}

impl From<FsError> for Stop {
    fn from(e: FsError) -> Self {
        Self::Failed(e)
    }
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Keep notifications in mutation order, including a cancel racing with
    /// pause. The listener runs outside the state lock.
    fn publish(&self) {
        let mut st = self.lock();
        if st.publishing {
            return;
        }
        st.publishing = true;
        while let Some(snapshot) = st.events.pop_front() {
            drop(st);
            (self.listener)(&snapshot);
            st = self.lock();
        }
        st.publishing = false;
    }

    /// Changes transfer `id` and tells the listener.
    fn update(&self, id: TransferId, change: impl FnOnce(&mut Entry)) {
        {
            let mut st = self.lock();
            let Some(entry) = st.entries.get_mut(&id) else {
                return;
            };
            change(entry);
            let snapshot = entry.info.clone();
            st.events.push_back(snapshot);
        }
        self.publish();
    }

    /// Starts waiting transfers while there are free slots.
    fn pump(self: &Arc<Self>) {
        loop {
            let (id, job, control) = {
                let mut st = self.lock();
                if st.running >= st.concurrency {
                    return;
                }
                let Some(id) = st.pending.pop_front() else {
                    return;
                };
                st.running += 1;
                st.starts += 1;
                let entry = st
                    .entries
                    .get_mut(&id)
                    .expect("a pending transfer is listed");
                let (request, control) = watch::channel(Control::Run);
                entry.control = Some(request);
                entry.last_progress = None;
                entry.last_found = None;
                entry.quiet = 0;
                entry.touch();
                entry.info.state = TransferState::Running;
                entry.info.queue_order = None;
                let (job, snapshot) = (entry.job.clone(), entry.info.clone());
                st.events.push_back(snapshot);
                (id, job, control)
            };
            log::info!(
                "transfer id={} direction={:?} state=running",
                id.0,
                job.direction
            );
            self.publish();
            let inner = Arc::clone(self);
            self.runtime().spawn(async move {
                inner.run(id, &job, control).await;
            });
        }
    }

    async fn run(
        self: &Arc<Self>,
        id: TransferId,
        job: &Job,
        mut control: watch::Receiver<Control>,
    ) {
        let sides = interruptible(&mut control, true, async {
            match job.direction {
                TransferDirection::Download => check_download_name(&job.name)?,
                TransferDirection::Copy => {
                    check_remote_name(&job.name)?;
                    if job.source.host().map(|host| &host.id)
                        == job.target.host().map(|host| &host.id)
                        || !job.source.is_absolute_remote_path()
                        || !job.target.is_absolute_remote_path()
                    {
                        return Err(FsError::Io(
                            "copy requires absolute paths on two different Hosts".into(),
                        ));
                    }
                }
                TransferDirection::Upload => {}
            }
            Ok::<_, FsError>((
                job.source.open(&self.local).await?,
                job.target.open(&self.local).await?,
            ))
        })
        .await;
        let (target, mut result) = match sides {
            Ok((source, target)) => {
                let result = tokio::select! {
                    result = self.attempt(id, job, &source, &target, &mut control) => result,
                    () = self.watch_stall(id) => unreachable!("the stall watch never ends"),
                };
                (Some(target), result)
            }
            Err(e) => (None, Err(e)),
        };
        if result.is_err() && *control.borrow() == Control::Cancel {
            result = Err(Stop::Cancelled);
        }
        if matches!(result, Ok(()) | Err(Stop::Cancelled))
            || (job.private && matches!(result, Err(Stop::Failed(_))))
        {
            let partials = {
                let mut st = self.lock();
                let entry = st
                    .entries
                    .get_mut(&id)
                    .expect("a running transfer is listed");
                std::mem::take(&mut entry.partials)
            };
            let live_target = match &target {
                Some(Side::Remote(fs, ..)) => Some(fs.as_ref()),
                _ => None,
            };
            self.cleanup(partials, live_target).await;
        }
        self.finish(id, result);
    }

    fn runtime(&self) -> tokio::runtime::Handle {
        self.runtime
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
            .expect("a transfer was queued on a runtime")
    }

    fn schedule_cleanup(self: &Arc<Self>, partials: Vec<StageLease>) {
        if !partials.is_empty() {
            let inner = self.clone();
            self.runtime().spawn(async move {
                inner.cleanup(partials, None).await;
            });
        }
    }

    async fn cleanup(self: &Arc<Self>, partials: Vec<StageLease>, live: Option<&dyn RemoteFs>) {
        for lease in partials {
            if lease.discard(live).await {
                let inner = Arc::downgrade(self);
                self.runtime().spawn(async move {
                    // A Connection must already exist. Retry in the
                    // background without holding a transfer slot or dialing.
                    let mut delay = Duration::from_secs(1);
                    loop {
                        tokio::time::sleep(delay).await;
                        if inner.strong_count() == 0 || !lease.discard(None).await {
                            break;
                        }
                        delay = (delay * 2).min(Duration::from_secs(30));
                    }
                });
            }
        }
    }

    fn finish(self: &Arc<Self>, id: TransferId, result: Result<(), Stop>) {
        let (result, late_cleanup, after) = {
            let mut st = self.lock();
            st.running -= 1;
            let State {
                entries,
                connections,
                pending,
                ..
            } = &mut *st;
            let entry = entries.get_mut(&id).expect("a running transfer is listed");
            let mut late_cleanup = Vec::new();
            let result = match (result, entry.control.take()) {
                (Err(_), Some(control)) if *control.borrow() == Control::Cancel => {
                    late_cleanup = std::mem::take(&mut entry.partials);
                    Err(Stop::Cancelled)
                }
                (Err(_), Some(control)) if *control.borrow() == Control::Restart => {
                    entry.info.queue_order = Some(pending.push_front(id));
                    Err(Stop::Restart)
                }
                (Err(Stop::Failed(FsError::NotConnected)), Some(control))
                    if *control.borrow() == Control::Pause =>
                {
                    Err(Stop::Paused)
                }
                (result, _) => result,
            };
            if matches!(result, Err(Stop::Failed(FsError::NotConnected)))
                && entry.auto_retry == AutoRetry::Available
                && entry.job.hosts().next().is_some()
                && entry.job.hosts().all(|host| connections.contains_key(host))
            {
                entry.auto_retry = AutoRetry::Waiting;
            }
            entry.answer = None;
            entry.info.state = match &result {
                Ok(()) => TransferState::Done,
                Err(Stop::Paused) => TransferState::Paused,
                Err(Stop::Restart) => TransferState::Queued,
                Err(Stop::Cancelled) => TransferState::Cancelled,
                Err(Stop::Failed(e)) => TransferState::Failed {
                    message: e.to_string(),
                },
            };
            if entry.info.state.is_finished() {
                if let Some(completion) = entry.completion.take() {
                    let outcome = match &result {
                        Ok(()) => Ok(()),
                        Err(Stop::Failed(error)) => Err(error.clone()),
                        Err(_) => Err(FsError::Io("transfer cancelled".into())),
                    };
                    let _ = completion.send(outcome);
                }
            }
            let snapshot = entry.info.clone();
            let batch = entry.batch;
            st.events.push_back(snapshot);
            // Authentication may have finished while the attempt was settling.
            st.queue_recovered(id);
            st.release_batch(batch);
            (result, late_cleanup, st.take_after_queue())
        };
        self.schedule_cleanup(late_cleanup);
        match &result {
            Ok(()) => log::info!("transfer id={} state=done", id.0),
            Err(Stop::Paused) => log::info!("transfer id={} state=paused", id.0),
            Err(Stop::Restart) => log::info!("transfer id={} state=restarting", id.0),
            Err(Stop::Cancelled) => log::info!("transfer id={} state=cancelled", id.0),
            Err(Stop::Failed(error)) => {
                log::warn!(
                    "transfer id={} state=failed error={}",
                    id.0,
                    error.log_kind()
                );
            }
        }
        self.publish();
        self.run_after_queue(after);
        self.pump();
    }

    /// Hands a due [`AfterQueue`] action to its listener.
    fn run_after_queue(&self, action: Option<AfterQueue>) {
        let Some(action) = action else {
            return;
        };
        log::info!("transfer queue finished action={action:?}");
        if let Some(run) = &*self.after_queue.lock().unwrap_or_else(|p| p.into_inner()) {
            run(action);
        }
    }

    async fn attempt(
        &self,
        id: TransferId,
        job: &Job,
        source: &Side,
        target: &Side,
        control: &mut watch::Receiver<Control>,
    ) -> Result<(), Stop> {
        let found = |files| self.found(id, files);
        let exclude = match job.direction {
            TransferDirection::Upload => self.lock().upload_exclude.clone(),
            _ => ExcludeRules::default(),
        };
        let (items, excluded) =
            interruptible(control, true, walk(source, job.direction, &exclude, &found)).await?;
        if job.private && (items.len() != 1 || items[0].stat.is_none()) {
            return Err(FsError::InvalidName.into());
        }

        self.update(id, |entry| {
            let files = items
                .iter()
                .filter_map(|i| Some((&i.rel, i.stat.as_ref()?.size)));
            entry.touch();
            let info = &mut entry.info;
            if matches!(info.state, TransferState::Calculating { .. }) {
                info.state = TransferState::Running;
            }
            info.excluded = excluded;
            info.files_total = files.clone().count() as u64;
            info.bytes_total = files.clone().map(|(_, size)| size).sum();
            let done = files.filter(|(rel, _)| entry.done.contains(*rel));
            info.files_done = done.clone().count() as u64;
            entry.completed_bytes = done.map(|(_, size)| size).sum();
            entry.active.clear();
            // Keep the last progress visible while a retry verifies its partial.
            // The first file's actual offset will replace it before copying.
            if entry.partials.is_empty() {
                info.bytes_done = entry.completed_bytes;
            } else {
                info.bytes_done = info
                    .bytes_done
                    .clamp(entry.completed_bytes, info.bytes_total);
            }
        });

        let items = match self.pack(id, job, source, target, &items, control).await? {
            Some(rest) if rest.is_empty() => return Ok(()),
            Some(rest) => rest,
            None => items,
        };

        let width = interruptible(control, true, async {
            Ok::<_, FsError>(self.files_at_once(&items, source, target).await)
        })
        .await?;
        let mut files_in = HashMap::<&str, usize>::new();
        for item in items.iter().filter(|item| item.stat.is_some()) {
            *files_in.entry(parent(&item.rel)).or_default() += 1;
        }
        let mut directories = HashMap::new();
        let mut copies = FuturesUnordered::new();
        let mut outcome = Ok(());
        for item in &items {
            if outcome.is_err() {
                break;
            }
            if let Err(stop) = control.borrow().check() {
                merge(&mut outcome, Err(stop));
                break;
            }
            let destination = target.at(&item.rel);
            let Some(source_stat) = &item.stat else {
                // Let destination creation finish before acknowledging a pause.
                let files = files_in.get(item.rel.as_str()).copied().unwrap_or(0);
                let prepared =
                    interruptible(control, false, self.prepare_directory(&destination, files));
                match alongside(&mut copies, &mut outcome, prepared).await {
                    Ok(directory) => {
                        self.moved(id);
                        directories.insert(item.rel.as_str(), directory);
                    }
                    Err(stop) => merge(&mut outcome, Err(stop)),
                }
                continue;
            };
            if self.lock().entries[&id].done.contains(&item.rel) {
                continue;
            }
            let (file, listing) = if item.rel.is_empty() {
                let parent = interruptible(control, true, destination.canonicalize_parent());
                match alongside(&mut copies, &mut outcome, parent).await {
                    Ok(file) => (file, None),
                    Err(stop) => {
                        merge(&mut outcome, Err(stop));
                        break;
                    }
                }
            } else {
                let Directory { side, listing } = &directories[parent(&item.rel)];
                (side.at(name(&item.rel)), listing.clone())
            };
            while copies.len() >= width {
                let copied = copies.next().await.expect("a copy is running");
                merge(&mut outcome, copied);
            }
            if outcome.is_err() {
                break;
            }
            copies.push(self.copy_file(
                id,
                job,
                source,
                (&item.rel, source_stat),
                (file, destination),
                listing,
                control.clone(),
            ));
        }
        // Every started file settles, so its staging file is accounted for.
        while let Some(copied) = copies.next().await {
            merge(&mut outcome, copied);
        }
        outcome
    }

    /// How many of `items`' files copy at once: the concurrency setting, and
    /// few enough that every running transfer fits a server's handle limit.
    async fn files_at_once(&self, items: &[Item], source: &Side, target: &Side) -> usize {
        let files = items.iter().filter(|item| item.stat.is_some()).count();
        if files < 2 {
            return 1;
        }
        let concurrency = self.lock().concurrency;
        let mut width = concurrency.min(files);
        for side in [source, target] {
            if let Side::Remote(fs, ..) = side {
                if let Some(limit) = fs.open_handle_limit().await {
                    // Each file holds at most one handle per side, and
                    // every running transfer may share this session.
                    let share = limit.saturating_sub(HANDLE_RESERVE) / concurrency;
                    width = width.min(share.max(1));
                }
            }
        }
        width
    }

    /// Makes `destination` a directory and notes what it already holds, so
    /// its files need no request each to find out. Only while this transfer
    /// is the only one running: another could add files after the listing.
    async fn prepare_directory(&self, destination: &Side, files: usize) -> FsResult<Directory> {
        let epoch = {
            let st = self.lock();
            (st.running == 1).then_some(st.starts)
        };
        let created = ensure_dir(destination).await?;
        let side = destination.canonicalize().await?;
        let entries = match epoch {
            Some(_) if created => Some(Vec::new()),
            // Listing costs a few requests, more than one file saves.
            Some(_) if files >= 2 => side.list_dir_no_follow().await.ok(),
            _ => None,
        };
        let listing = epoch.zip(entries).map(|(epoch, entries)| {
            Arc::new(Listing {
                entries: entries.into_iter().map(|e| (e.name.clone(), e)).collect(),
                epoch,
            })
        });
        Ok(Directory { side, listing })
    }

    /// Copies one file of the transfer: `file` is where it goes, and
    /// `destination` the same path as the user sees it.
    #[allow(clippy::too_many_arguments)]
    async fn copy_file(
        &self,
        id: TransferId,
        job: &Job,
        source: &Side,
        (rel, source_stat): (&str, &FileStat),
        (file, destination): (Side, Side),
        listing: Option<Arc<Listing>>,
        mut control: watch::Receiver<Control>,
    ) -> Result<(), Stop> {
        let control = &mut control;
        let parked = file.sibling()?;
        let slot = self.stages.for_path(&parked);
        let mut partial = {
            // Another transfer may be writing the same destination.
            let _waiting = self.quiet(id);
            interruptible(control, true, async { Ok::<_, FsError>(slot.lock().await) }).await?
        };
        let listing = listing.filter(|listing| self.lock().starts == listing.epoch);
        let listed = listing.as_ref().and_then(|listing| listing.existing(&file));
        let decision = interruptible(control, true, async {
            let existing = match listed {
                Some(existing) => existing,
                None => match file.stat().await {
                    Ok(stat) => Some(stat),
                    Err(FsError::NotFound(_)) => None,
                    Err(e) => return Err(Stop::from(e)),
                },
            };
            match existing {
                Some(_) if job.private => Err(FsError::AlreadyExists(destination.display()).into()),
                Some(stat) if stat.kind == FileKind::Dir => {
                    Err(FsError::NotADirectory(destination.display()).into())
                }
                Some(stat) if self.skips(source_stat, &stat) => Ok(Decision::Leave),
                Some(stat) => {
                    let asked = self
                        .lock()
                        .entries
                        .get_mut(&id)
                        .and_then(|entry| entry.answers.remove(rel));
                    let resolution = match asked {
                        Some(resolution) => resolution,
                        None => {
                            let path = destination.display();
                            self.settle_conflict(id, path, source_stat, &stat).await?
                        }
                    };
                    Ok(match resolution {
                        Resolution::Overwrite => Decision::Write(Some(stat)),
                        Resolution::Skip => Decision::Leave,
                        Resolution::KeepBoth => {
                            Decision::Beside(free_name(&file, &destination).await?)
                        }
                    })
                }
                None => Ok(Decision::Write(None)),
            }
        })
        .await?;
        let original = match decision {
            Decision::Write(original) => Some(original),
            Decision::Leave => None,
            Decision::Beside((file, destination)) => {
                // Copied under its new name, as a file of its own.
                drop(partial);
                return Box::pin(self.copy_file(
                    id,
                    job,
                    source,
                    (rel, source_stat),
                    (file, destination),
                    None,
                    control.clone(),
                ))
                .await;
            }
        };
        if let Some(original) = original {
            let source = source.at(rel);
            let parked_absent = listing
                .as_ref()
                .is_some_and(|listing| !listing.holds(&parked));
            let mut stage = StagedWrite::new(&file, parked, original, job.private);
            let reserved = self.lock().entries[&id]
                .partials
                .iter()
                .find(|lease| lease.reserved && Arc::ptr_eq(&lease.slot, &slot))
                .map(|lease| lease.partial.clone());
            let previous = reserved.as_deref().or(partial.as_deref());
            let result = self
                .copy(
                    id,
                    rel,
                    &source,
                    source_stat,
                    &mut stage,
                    previous,
                    parked_absent && previous.is_none(),
                    control,
                )
                .await;
            if result.is_ok() {
                if reserved.is_none() {
                    *partial = None;
                }
            } else {
                // Keep a paused transfer's unique stage available to that
                // transfer when another job uses the same destination.
                let reserve = matches!(result, Err(Stop::Paused))
                    || (reserved.is_some()
                        && (partial.is_some() || *control.borrow() == Control::Cancel));
                if !reserve && *control.borrow() != Control::Cancel {
                    stage.park().await;
                }
                if let Some(retained) =
                    stage.partial(&source, source_stat, job.target.opener(), previous)
                {
                    let retained = Arc::new(retained);
                    if !reserve || reserved.is_none() {
                        *partial = (!reserve).then(|| retained.clone());
                    }
                    let mut st = self.lock();
                    let leases = &mut st
                        .entries
                        .get_mut(&id)
                        .expect("a running transfer is listed")
                        .partials;
                    leases.retain(|lease| !Arc::ptr_eq(&lease.slot, &slot));
                    leases.push(StageLease {
                        slot: slot.clone(),
                        partial: retained,
                        reserved: reserve,
                    });
                }
            }
            result?;
        } else {
            self.set_file_offset(id, rel, 0);
            self.progress(id, rel, source_stat.size);
        }
        self.file_done(id, rel, source_stat.size);
        Ok(())
    }

    /// Whether a destination file is left alone without asking, being the
    /// same as its source.
    fn skips(&self, source: &FileStat, destination: &FileStat) -> bool {
        self.lock().skip_identical && compare(source, destination) == Comparison::Same
    }

    /// What to do with `path`, which `source` would replace: the default
    /// answer, the batch's answer to all, or the user's.
    async fn settle_conflict(
        &self,
        id: TransferId,
        path: String,
        source: &FileStat,
        destination: &FileStat,
    ) -> Result<Resolution, Stop> {
        let standing = || {
            let st = self.lock();
            let entry = st.entries.get(&id)?;
            // As root, every overwrite is the user's answer to its own question.
            let elevated = entry.info.writes_elevated();
            let may_stand = |action: &ConflictAction| {
                !elevated
                    || !matches!(
                        action,
                        ConflictAction::Overwrite | ConflictAction::OverwriteIfNewer
                    )
            };
            entry
                .standing
                .filter(may_stand)
                .or(st.conflict_default.filter(may_stand))
                .or_else(|| st.answer_all.get(&entry.batch).copied().filter(may_stand))
        };
        if let Some(action) = standing() {
            return Ok(resolve(action, source, destination));
        }
        // Waiting for this question, or for another transfer's, is no stall.
        let _waiting = self.quiet(id);
        let _turn = self.asking.lock().await;
        if let Some(action) = standing() {
            return Ok(resolve(action, source, destination));
        }
        let (tx, rx) = oneshot::channel();
        self.update(id, |entry| {
            entry.answer = Some(tx);
            entry.info.state = TransferState::Conflict {
                path,
                source: source.into(),
                destination: destination.into(),
            };
        });
        // `TransferQueue::answer` has set the state back to running.
        let answer = rx.await.map_err(|_| Stop::Cancelled)?;
        Ok(resolve(answer.action(), source, destination))
    }

    /// Copies `source` through `stage`. `skip_parked` says a listing found no
    /// parked partial to claim.
    #[allow(clippy::too_many_arguments)]
    async fn copy(
        &self,
        id: TransferId,
        rel: &str,
        source: &Side,
        source_stat: &FileStat,
        stage: &mut StagedWrite<'_>,
        previous: Option<&Partial>,
        skip_parked: bool,
        control: &mut watch::Receiver<Control>,
    ) -> Result<(), Stop> {
        control.borrow().check()?;
        // Let the claim and the open below finish. A server can move or
        // create the file before sending its reply.
        stage.claim(previous, skip_parked).await?;
        let plan = interruptible(control, true, stage.plan(source, source_stat, previous)).await?;
        let (mut reader, mut writer, offset, unprotected) = match stage.begin(source, plan).await? {
            OpenedWrite::Staged(reader, writer, offset) => {
                self.set_file_offset(id, rel, offset);
                (reader, writer, offset, false)
            }
            OpenedWrite::NeedsInPlace(reader) => {
                control.borrow().check()?;
                self.set_file_offset(id, rel, 0);
                if !self.lock().entries[&id].info.unprotected {
                    self.update(id, |entry| entry.info.unprotected = true);
                }
                // Publishing the warning can itself let the user interrupt.
                control.borrow().check()?;
                (
                    reader,
                    stage.begin_in_place(source_stat.size).await?,
                    0,
                    true,
                )
            }
        };
        let mut copied = async {
            let mut buf = vec![0; CHUNK];
            // Copy the size the walk found: stopping there saves asking for
            // an end of file, a round trip per remote file.
            let mut remaining = source_stat.size.saturating_sub(offset);
            while remaining > 0 {
                let want = remaining.min(CHUNK as u64) as usize;
                // An in-place overwrite has no staging file. Once started,
                // finish that file before honoring a pause.
                let want = self.limit.step(want);
                let n = interruptible(control, !unprotected, async {
                    reader
                        .read(&mut buf[..want])
                        .await
                        .map_err(|e| source.io_error(e))
                })
                .await?;
                if n == 0 {
                    break;
                }
                remaining -= n as u64;
                self.throttle(id, control, !unprotected, n).await?;
                interruptible(control, false, async {
                    writer
                        .write_all(&buf[..n])
                        .await
                        .map_err(|e| stage.target().io_error(e))
                })
                .await?;
                self.progress(id, rel, n as u64);
            }
            interruptible(control, false, async {
                writer
                    .shutdown()
                    .await
                    .map_err(|e| stage.target().io_error(e))
            })
            .await
        }
        .await;
        drop(reader);
        if matches!(copied, Err(Stop::Paused)) {
            // Close the writer before exposing the partial or releasing the slot.
            // A copy that will start over has no partial to keep, and a
            // writer that announced its size cannot close early.
            if let Err(e) = writer.shutdown().await {
                if stage.resumable(source) {
                    copied = Err(stage.target().io_error(e).into());
                }
            }
        } else if copied.is_err() && matches!(stage.target(), Side::Local(..)) {
            // A local write may still be running in Tokio's blocking pool.
            // Settle it before cleanup or another copy can use the same path.
            let _ = writer.shutdown().await;
        }
        drop(writer);

        // A private upload stays readable by its owner alone.
        let kept = (self.lock().keep_metadata && !stage.private()).then_some(source_stat);
        let result = async {
            copied?;
            if !unprotected {
                control.borrow().check()?;
                stage.prepare(kept).await?;
            } else if let Some(source) = kept {
                stage.target().keep_metadata(source, None).await?;
            }
            if *control.borrow() == Control::Cancel {
                return Err(Stop::Cancelled);
            }
            // Once preparation starts, finish publication. The staged file
            // may become read-only, and remote replacement can take two requests.
            if !unprotected {
                stage.commit().await?;
            }
            Ok(())
        }
        .await;
        if result.is_err() && unprotected {
            stage.discard_unprotected().await;
        }
        result
    }

    /// Starts counting file `rel` from `offset` bytes.
    fn set_file_offset(&self, id: TransferId, rel: &str, offset: u64) {
        {
            let mut st = self.lock();
            let entry = st
                .entries
                .get_mut(&id)
                .expect("a running transfer is listed");
            entry.active.insert(rel.to_owned(), offset);
            let bytes_done = entry.completed_bytes + entry.active.values().sum::<u64>();
            let woke = entry.touch();
            if !woke && offset == 0 && entry.info.bytes_done == bytes_done {
                return;
            }
            entry.info.bytes_done = bytes_done;
            entry.last_progress = Some(Instant::now());
            let snapshot = entry.info.clone();
            st.events.push_back(snapshot);
        }
        self.publish();
    }

    /// Counts `bytes` more of file `rel` done; tells the listener at most
    /// every [`PROGRESS_INTERVAL`].
    fn progress(&self, id: TransferId, rel: &str, bytes: u64) {
        {
            let mut st = self.lock();
            let Some(entry) = st.entries.get_mut(&id) else {
                return;
            };
            entry.info.bytes_done += bytes;
            if let Some(active) = entry.active.get_mut(rel) {
                *active += bytes;
            }
            let woke = entry.touch();
            let now = Instant::now();
            if !woke
                && entry
                    .last_progress
                    .is_some_and(|last| now.duration_since(last) < PROGRESS_INTERVAL)
            {
                return;
            }
            entry.last_progress = Some(now);
            let snapshot = entry.info.clone();
            st.events.push_back(snapshot);
        }
        self.publish();
    }

    fn file_done(&self, id: TransferId, rel: &str, size: u64) {
        self.change(id, |entry| {
            entry.done.insert(rel.to_owned());
            entry.active.remove(rel);
            entry.completed_bytes += size;
            entry.info.files_done += 1;
            entry.touch()
        });
    }

    /// Notes that transfer `id` moved without moving bytes (a folder made).
    fn moved(&self, id: TransferId) {
        self.change(id, Entry::touch);
    }

    /// Changes transfer `id`, telling the listener only when `change` says so.
    fn change(&self, id: TransferId, change: impl FnOnce(&mut Entry) -> bool) {
        let changed = {
            let mut st = self.lock();
            let Some(entry) = st.entries.get_mut(&id) else {
                return;
            };
            let changed = change(entry);
            if changed {
                let snapshot = entry.info.clone();
                st.events.push_back(snapshot);
            }
            changed
        };
        if changed {
            self.publish();
        }
    }

    /// Waits until the speed limit has paid for `bytes` transfer `id` read
    /// (at most [`SpeedLimit::step`] at a time) before they are written on.
    /// Waiting for the limit is no stall.
    async fn throttle(
        &self,
        id: TransferId,
        control: &mut watch::Receiver<Control>,
        pausable: bool,
        bytes: usize,
    ) -> Result<(), Stop> {
        if !self.limit.limited() {
            return Ok(());
        }
        let _waiting = self.quiet(id);
        interruptible(control, pausable, async {
            self.limit.acquire(bytes).await;
            Ok::<_, FsError>(())
        })
        .await
    }

    /// Marks a wait that moves nothing and is no stall (another transfer's
    /// question, the Host unpacking an archive) until the guard is dropped.
    fn quiet(&self, id: TransferId) -> Quiet<'_> {
        self.change(id, |entry| {
            entry.quiet += 1;
            entry.touch()
        });
        Quiet { inner: self, id }
    }

    /// Shows that transfer `id`'s walk has found `files` files so far: at
    /// once when it starts and on its first find, then at most every
    /// [`PROGRESS_INTERVAL`].
    fn found(&self, id: TransferId, files: u64) {
        self.change(id, |entry| {
            let now = tokio::time::Instant::now();
            match entry.info.state {
                TransferState::Calculating { files: shown } if shown == files => return false,
                TransferState::Calculating { .. }
                    if entry
                        .last_found
                        .is_some_and(|last| now.duration_since(last) < PROGRESS_INTERVAL) =>
                {
                    return false;
                }
                TransferState::Calculating { .. } => entry.last_found = Some(now),
                TransferState::Running | TransferState::Stalled => {}
                _ => return false,
            }
            entry.touch();
            entry.info.state = TransferState::Calculating { files };
            true
        });
    }

    /// Marks transfer `id` [`TransferState::Stalled`] whenever it runs for
    /// [`STALL_AFTER`] without moving. Runs alongside an attempt; never ends.
    async fn watch_stall(&self, id: TransferId) {
        let mut wait = STALL_AFTER;
        loop {
            tokio::time::sleep(wait).await;
            let now = tokio::time::Instant::now();
            let mut stalled = false;
            self.change(id, |entry| {
                let due = entry.activity + STALL_AFTER;
                wait = if due > now { due - now } else { STALL_AFTER };
                stalled =
                    entry.info.state == TransferState::Running && entry.quiet == 0 && due <= now;
                if stalled {
                    entry.info.state = TransferState::Stalled;
                }
                stalled
            });
            if stalled {
                log::info!("transfer id={} state=stalled", id.0);
            }
        }
    }
}

/// See [`Inner::quiet`].
struct Quiet<'a> {
    inner: &'a Inner,
    id: TransferId,
}

impl Drop for Quiet<'_> {
    fn drop(&mut self) {
        self.inner.change(self.id, |entry| {
            entry.quiet = entry.quiet.saturating_sub(1);
            entry.touch()
        });
    }
}

async fn interruptible<T, E>(
    control: &mut watch::Receiver<Control>,
    pausable: bool,
    operation: impl Future<Output = Result<T, E>>,
) -> Result<T, Stop>
where
    Stop: From<E>,
{
    tokio::select! {
        biased;
        request = control.wait_for(|request| {
            *request == Control::Cancel
                || (pausable && matches!(*request, Control::Pause | Control::Restart))
        }) => {
            if request.is_ok_and(|request| *request != Control::Cancel) {
                Err(Stop::Paused)
            } else {
                Err(Stop::Cancelled)
            }
        }
        result = operation => result.map_err(Stop::from),
    }
}

/// Keeps the first reason a folder's copies stopped. A failure outranks a
/// pause or cancel seen by another file, so its message is not lost.
fn merge(outcome: &mut Result<(), Stop>, next: Result<(), Stop>) {
    match (&*outcome, next) {
        (_, Ok(())) => {}
        (Ok(()), Err(stop))
        | (Err(Stop::Paused | Stop::Cancelled), Err(stop @ Stop::Failed(_))) => {
            *outcome = Err(stop);
        }
        _ => {}
    }
}

/// Runs `operation` while the running copies keep going.
async fn alongside<T>(
    copies: &mut FuturesUnordered<impl Future<Output = Result<(), Stop>>>,
    outcome: &mut Result<(), Stop>,
    operation: impl Future<Output = T>,
) -> T {
    tokio::pin!(operation);
    loop {
        tokio::select! {
            biased;
            value = &mut operation => return value,
            Some(copied) = copies.next(), if !copies.is_empty() => merge(outcome, copied),
        }
    }
}

/// What a file's copy does with its destination.
enum Decision {
    /// Writes it, replacing the file there now, if any.
    Write(Option<FileStat>),
    /// Leaves the file there alone.
    Leave,
    /// Writes beside it: the free path to copy to, and how the user sees it.
    Beside((Side, Side)),
}

/// The first of `file`'s numbered names ([`numbered_name`]) that nothing
/// holds, with `destination` (the same path as the user sees it) renamed alike.
async fn free_name(file: &Side, destination: &Side) -> Result<(Side, Side), Stop> {
    let base = file.file_name().ok_or(FsError::InvalidName)?.to_owned();
    for n in 1..MAX_NUMBERED_NAMES {
        let name = numbered_name(&base, n);
        let candidate = file.with_name(&name);
        match candidate.lstat().await {
            Err(FsError::NotFound(_)) => return Ok((candidate, destination.with_name(&name))),
            Ok(_) => {}
            Err(error) => return Err(error.into()),
        }
    }
    Err(FsError::AlreadyExists(destination.display()).into())
}

fn parent(rel: &str) -> &str {
    rel.rsplit_once('/').map_or("", |(parent, _)| parent)
}

fn name(rel: &str) -> &str {
    rel.rsplit_once('/').map_or(rel, |(_, name)| name)
}

/// A destination directory of a folder transfer.
struct Directory {
    side: Side,
    listing: Option<Arc<Listing>>,
}

/// What a destination directory held when its transfer was the only one
/// running ([`State::starts`] was `epoch`).
struct Listing {
    entries: HashMap<String, FileEntry>,
    epoch: u64,
}

impl Listing {
    /// Whether `file` existed, when the listing can tell (symlinks, special
    /// files and files of unknown size need a `stat`).
    fn existing(&self, file: &Side) -> Option<Option<FileStat>> {
        let Some(entry) = self.entries.get(file.file_name()?) else {
            return Some(None);
        };
        let known = match entry.kind {
            FileKind::File => !entry.size_unknown,
            FileKind::Dir => true,
            _ => false,
        };
        known.then_some(Some(FileStat {
            kind: entry.kind,
            size: entry.size,
            modified: entry.modified,
            permissions: entry.permissions,
        }))
    }

    fn holds(&self, file: &Side) -> bool {
        file.file_name()
            .is_none_or(|name| self.entries.contains_key(name))
    }
}

/// One thing to create at the destination.
#[derive(Clone)]
struct Item {
    rel: String,
    /// Source metadata for a file. A directory has no bytes to copy.
    stat: Option<FileStat>,
}

/// Accepts only a single filename representable on the receiving filesystem.
fn remote_name(path: &str) -> &str {
    path.rsplit('/')
        .find(|part| !part.is_empty())
        .unwrap_or(path)
}

fn check_remote_name(name: &str) -> FsResult<()> {
    if matches!(name, "" | "." | "..") || name.contains(['/', '\0']) {
        return Err(FsError::Io(format!("invalid remote filename: {name:?}")));
    }
    Ok(())
}

fn check_download_name(name: &str) -> FsResult<()> {
    let invalid = matches!(name, "" | "." | "..") || name.contains(['/', '\0']);
    #[cfg(windows)]
    let invalid = invalid || {
        let stem = name
            .split('.')
            .next()
            .unwrap_or("")
            .trim_end_matches(' ')
            .to_ascii_uppercase();
        let reserved_port = stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|num| {
                matches!(
                    num,
                    "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            });
        name.contains(['\\', ':', '<', '>', '"', '|', '?', '*'])
            || name.chars().any(|ch| ch <= '\u{1f}')
            || name.ends_with(['.', ' '])
            || matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
            || reserved_port
    };
    if invalid {
        return Err(FsError::Io(format!("invalid local filename: {name:?}")));
    }
    Ok(())
}

/// The source's folders (each before its contents) and files. Symlinks to
/// files are copied as files; symlinks to folders are not followed (they
/// could loop), nor are sockets, devices and FIFOs. A folder's walk tells
/// `found` how many files it has found: 0 first, then after each listing.
/// Entries `exclude` matches are left out (an excluded folder unlisted);
/// returns the items and how many entries were left out.
async fn walk(
    source: &Side,
    direction: TransferDirection,
    exclude: &ExcludeRules,
    found: &(dyn Fn(u64) + Sync),
) -> FsResult<(Vec<Item>, u64)> {
    let root = source.stat().await?;
    match root.kind {
        FileKind::File => {
            return Ok((
                vec![Item {
                    rel: String::new(),
                    stat: Some(root),
                }],
                0,
            ))
        }
        FileKind::Dir => {}
        _ => {
            return Err(FsError::Io(format!(
                "{}: not a file or folder",
                source.display()
            )))
        }
    }
    found(0);
    let mut items = Vec::new();
    let mut files = 0;
    let mut excluded = 0;
    let mut dirs = vec![String::new()];
    while let Some(dir) = dirs.pop() {
        let mut entries = source.at(&dir).list_dir().await?;
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        items.push(Item {
            rel: dir.clone(),
            stat: None,
        });
        for entry in entries {
            match direction {
                TransferDirection::Download => check_download_name(&entry.name)?,
                TransferDirection::Copy => check_remote_name(&entry.name)?,
                TransferDirection::Upload => {}
            }
            let rel = if dir.is_empty() {
                entry.name.clone()
            } else {
                format!("{dir}/{}", entry.name)
            };
            if exclude.excludes(&rel, entry.kind == FileKind::Dir) {
                excluded += 1;
                continue;
            }
            match (entry.kind, entry.link_target) {
                (FileKind::Dir, _) => {
                    dirs.push(rel);
                    continue;
                }
                (FileKind::File, _) => items.push(Item {
                    rel,
                    stat: Some(FileStat {
                        kind: FileKind::File,
                        size: entry.size,
                        modified: entry.modified,
                        permissions: entry.permissions,
                    }),
                }),
                (FileKind::Symlink, Some(FileKind::File)) => {
                    let stat = source.at(&rel).stat().await?;
                    items.push(Item {
                        rel,
                        stat: Some(stat),
                    });
                }
                _ => continue,
            }
            files += 1;
        }
        found(files);
    }
    Ok((items, excluded))
}

/// Makes the destination a directory; an existing one is merged into.
/// Returns whether it was created.
async fn ensure_dir(target: &Side) -> FsResult<bool> {
    match target.stat().await {
        Ok(stat) if stat.kind == FileKind::Dir => Ok(false),
        Ok(_) => Err(FsError::NotADirectory(target.display())),
        Err(FsError::NotFound(_)) => target.create_dir().await.map(|()| true),
        Err(e) => Err(e),
    }
}
