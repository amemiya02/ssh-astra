//! One command run on several Hosts (a Snippet sent to several Hosts), with
//! no Terminal: each Host's Connection comes from the caller's `connect`
//! (the normal connect, prompts included), the command goes through
//! [`Connection::exec_until`], and each Host's outcome is reported as soon
//! as it is known. At most [`HostRunLimits::concurrency`] Hosts connect or
//! run at once; each command has its own deadline.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use futures_util::stream::{self, StreamExt};
use tokio::sync::watch;

use super::{Connection, ExecError, ExecLimits, ExecOutput};

/// The most Hosts a run connects to or runs on at once.
pub const MAX_CONCURRENT_HOSTS: usize = 8;
/// The longest a command may run on one Host.
pub const MAX_HOST_RUN_TIMEOUT: Duration = Duration::from_secs(3600);
const MIN_HOST_RUN_TIMEOUT: Duration = Duration::from_secs(1);

/// How many Hosts run at once and how long each command may take (from
/// its start, not counting the connect, which has its own timeouts).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HostRunLimits {
    concurrency: usize,
    exec: ExecLimits,
}

impl HostRunLimits {
    /// [`MAX_CONCURRENT_HOSTS`] at once; `timeout` is kept between 1 s and
    /// [`MAX_HOST_RUN_TIMEOUT`].
    pub fn new(timeout: Duration) -> Self {
        Self {
            concurrency: MAX_CONCURRENT_HOSTS,
            exec: ExecLimits::within(timeout.clamp(MIN_HOST_RUN_TIMEOUT, MAX_HOST_RUN_TIMEOUT)),
        }
    }

    /// Fewer Hosts at once: between 1 and [`MAX_CONCURRENT_HOSTS`].
    pub fn with_concurrency(self, concurrency: usize) -> Self {
        Self {
            concurrency: concurrency.clamp(1, MAX_CONCURRENT_HOSTS),
            ..self
        }
    }

    pub fn concurrency(&self) -> usize {
        self.concurrency
    }

    pub fn timeout(&self) -> Duration {
        self.exec.timeout
    }
}

/// One Host of a run and the command it runs (each Host may have its own:
/// a Snippet fills in each Host's address and user).
#[derive(Debug, Clone)]
pub struct HostRunTarget<T> {
    pub host: T,
    pub command: String,
}

/// What happened on one Host, reported with its index in the targets.
#[derive(Debug)]
pub enum HostRunEvent<E> {
    /// Its turn came: the connect started.
    Connecting,
    /// Connected; the command started.
    Running,
    /// The last event for the Host.
    Finished(HostRunOutcome<E>),
}

#[derive(Debug)]
pub enum HostRunOutcome<E> {
    /// The command ended with an exit status (its stdout and stderr).
    Exited(ExecOutput),
    Failed(HostRunError<E>),
}

#[derive(Debug)]
pub enum HostRunError<E> {
    /// The caller's connect failed.
    Connect(E),
    /// The command ran out of time, exceeded the output limit, was killed...
    Exec(ExecError),
    /// The run was stopped before the Host finished (or before its turn).
    Stopped,
}

/// Stops a run: Hosts waiting for their turn are skipped, connects are
/// abandoned and running commands ended.
#[derive(Debug)]
pub struct HostRunStop(watch::Sender<bool>);

impl Default for HostRunStop {
    fn default() -> Self {
        Self::new()
    }
}

impl HostRunStop {
    pub fn new() -> Self {
        Self(watch::Sender::new(false))
    }

    pub fn stop(&self) {
        self.0.send_replace(true);
    }

    pub fn is_stopped(&self) -> bool {
        *self.0.borrow()
    }

    async fn stopped(&self) {
        let mut stopped = self.0.subscribe();
        // The sender is `self`, so the wait ends only with `stop`.
        let _ = stopped.wait_for(|stopped| *stopped).await;
    }
}

/// Runs each target's command on its Host, reporting each Host's events to
/// `on_event` with its index in `targets`; returns once every Host finished.
pub async fn run_on_hosts<T, E, C, Fut>(
    targets: &[HostRunTarget<T>],
    limits: HostRunLimits,
    connect: C,
    stop: &HostRunStop,
    on_event: impl Fn(usize, HostRunEvent<E>),
) where
    C: Fn(&T) -> Fut,
    Fut: Future<Output = Result<Arc<Connection>, E>>,
{
    let (connect, on_event) = (&connect, &on_event);
    // Each Host's future is made only when a slot is free, so a Host still
    // waiting when the run stops never connects. (Indices, not borrowed
    // items, keep the futures `Send` for callers that spawn them.)
    stream::iter(0..targets.len())
        .map(|index| async move {
            let target = &targets[index];
            let outcome = if stop.is_stopped() {
                HostRunOutcome::Failed(HostRunError::Stopped)
            } else {
                on_event(index, HostRunEvent::Connecting);
                run_one(target, limits, connect, stop, |event| {
                    on_event(index, event)
                })
                .await
            };
            on_event(index, HostRunEvent::Finished(outcome));
        })
        .buffer_unordered(limits.concurrency)
        .for_each(|()| async {})
        .await;
}

async fn run_one<T, E, C, Fut>(
    target: &HostRunTarget<T>,
    limits: HostRunLimits,
    connect: &C,
    stop: &HostRunStop,
    on_event: impl Fn(HostRunEvent<E>),
) -> HostRunOutcome<E>
where
    C: Fn(&T) -> Fut,
    Fut: Future<Output = Result<Arc<Connection>, E>>,
{
    let connected = tokio::select! {
        biased;
        () = stop.stopped() => return HostRunOutcome::Failed(HostRunError::Stopped),
        connected = connect(&target.host) => connected,
    };
    let connection = match connected {
        Ok(connection) => connection,
        Err(error) => return HostRunOutcome::Failed(HostRunError::Connect(error)),
    };
    on_event(HostRunEvent::Running);
    match connection
        .exec_until(&target.command, limits.exec, stop.stopped())
        .await
    {
        Ok(output) => HostRunOutcome::Exited(output),
        Err(ExecError::Stopped) => HostRunOutcome::Failed(HostRunError::Stopped),
        Err(error) => HostRunOutcome::Failed(HostRunError::Exec(error)),
    }
}
