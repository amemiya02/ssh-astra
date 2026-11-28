//! Output backpressure: a Terminal's reader stops taking output from its shell
//! while the screen is too far behind.
//!
//! The screen acknowledges the bytes it has written. Once more than
//! [`OutputFlow::HIGH_WATER`] bytes are unacknowledged the reader pauses, and it
//! resumes when no more than [`OutputFlow::LOW_WATER`] are. A paused reader stops
//! reading the SSH channel or the local PTY, so the shell's writes block.

use std::fmt;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

use tokio::sync::Notify;

/// Shared between a Terminal's reader, which waits on it, and whoever
/// delivers its output and takes acknowledgements. Cloning shares the same
/// counter.
#[derive(Clone)]
pub struct OutputFlow(Option<Arc<Shared>>);

struct Shared {
    state: Mutex<State>,
    blocking: Condvar,
    resumed: Notify,
}

#[derive(Default)]
struct State {
    unacknowledged: usize,
    paused: bool,
    closed: bool,
}

impl OutputFlow {
    /// More unacknowledged bytes than this pause the reader.
    pub const HIGH_WATER: usize = 512 * 1024;
    /// A paused reader resumes once no more than this is unacknowledged.
    pub const LOW_WATER: usize = 128 * 1024;

    /// A flow paced by acknowledgements.
    pub fn new() -> Self {
        Self(Some(Arc::new(Shared {
            state: Mutex::default(),
            blocking: Condvar::new(),
            resumed: Notify::new(),
        })))
    }

    /// A flow that never pauses, for readers without a screen to pace them.
    pub fn unlimited() -> Self {
        Self(None)
    }

    /// Counts output handed to the screen.
    pub fn delivered(&self, bytes: usize) {
        let Some(shared) = &self.0 else { return };
        let mut state = shared.lock();
        state.unacknowledged = state.unacknowledged.saturating_add(bytes);
        if !state.closed && state.unacknowledged > Self::HIGH_WATER {
            state.paused = true;
        }
    }

    /// The screen has written `bytes` more of the delivered output.
    pub fn acknowledge(&self, bytes: usize) {
        let Some(shared) = &self.0 else { return };
        let mut state = shared.lock();
        state.unacknowledged = state.unacknowledged.saturating_sub(bytes);
        if state.paused && state.unacknowledged <= Self::LOW_WATER {
            state.paused = false;
            shared.wake();
        }
    }

    /// A new screen took over with `outstanding` bytes still to write; what the
    /// previous screen never acknowledged is forgotten.
    pub fn restart(&self, outstanding: usize) {
        let Some(shared) = &self.0 else { return };
        let mut state = shared.lock();
        state.unacknowledged = outstanding;
        let paused = !state.closed && outstanding > Self::HIGH_WATER;
        if state.paused && !paused {
            shared.wake();
        }
        state.paused = paused;
    }

    /// Releases a waiting reader for good: the Terminal is closing.
    pub fn close(&self) {
        let Some(shared) = &self.0 else { return };
        let mut state = shared.lock();
        state.closed = true;
        state.paused = false;
        shared.wake();
    }

    pub fn is_paused(&self) -> bool {
        self.0.as_ref().is_some_and(|shared| shared.lock().paused)
    }

    pub fn unacknowledged(&self) -> usize {
        self.0
            .as_ref()
            .map_or(0, |shared| shared.lock().unacknowledged)
    }

    /// Blocks the calling thread while paused.
    pub fn wait(&self) {
        let Some(shared) = &self.0 else { return };
        let state = shared.lock();
        drop(
            shared
                .blocking
                .wait_while(state, |state| state.paused)
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
        );
    }

    /// Resolves once not paused.
    pub async fn ready(&self) {
        let Some(shared) = &self.0 else { return };
        loop {
            let resumed = shared.resumed.notified();
            tokio::pin!(resumed);
            resumed.as_mut().enable();
            if !shared.lock().paused {
                return;
            }
            resumed.await;
        }
    }
}

impl Default for OutputFlow {
    fn default() -> Self {
        Self::unlimited()
    }
}

impl PartialEq for OutputFlow {
    fn eq(&self, other: &Self) -> bool {
        match (&self.0, &other.0) {
            (Some(a), Some(b)) => Arc::ptr_eq(a, b),
            (None, None) => true,
            _ => false,
        }
    }
}

impl Eq for OutputFlow {}

impl fmt::Debug for OutputFlow {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.0 {
            Some(_) => write!(f, "OutputFlow({} unacknowledged)", self.unacknowledged()),
            None => f.write_str("OutputFlow(unlimited)"),
        }
    }
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn wake(&self) {
        self.blocking.notify_all();
        self.resumed.notify_waiters();
    }
}
