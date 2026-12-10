//! Connection health: whether a Connection's server answers, and how fast.
//!
//! The core watches the requests that want a reply on the transport: the
//! scheduled keepalives (russh sends them after a quiet keepalive interval)
//! and the early probes sent while typed input waits for its echo. A
//! Connection is `Slow` while its last answer took [`SLOW_REPLY`] or longer,
//! or a request has waited that long; `Unresponsive` once a request has
//! waited [`UNRESPONSIVE_AFTER`] without a reply while the transport has not
//! failed. Health itself disconnects nothing.
//!
//! The keepalive limit does: a Connection whose server has said nothing
//! for its loss limit (that many keepalive intervals since the oldest
//! request still waiting, or since the last answer if later) is suspected
//! lost. For [`RECOVERY_GRACE`] the original Connection is then probed
//! (scheduled keepalives go on, plus one probe each [`PROBE_GAP`]); any
//! answer keeps it, and everything on it carries on as before. Only after
//! the grace period with no answer is it lost: its transport is cut, and
//! everything on it sees a drop (remote Terminals reconnect).
//!
//! [`HealthTracker`] and [`EchoWait`] are pure (every call takes `now`); the
//! [`HealthMonitor`] a Connection holds pushes the tracker's state through a
//! `watch` channel, waking on its own when it changes with time.

use crate::util::MutexExt;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use serde::Serialize;
use tokio::sync::{oneshot, watch, Notify};
use tokio::time::Instant;

use super::link::LinkCut;
use super::Connection;

/// An answer this late, or a request waiting this long, makes a Connection slow.
pub const SLOW_REPLY: Duration = Duration::from_millis(500);
/// A request waiting this long without an answer makes a Connection unresponsive.
pub const UNRESPONSIVE_AFTER: Duration = Duration::from_secs(3);
/// Typed input waiting this long for any output sends the next keepalive early.
pub const ECHO_WAIT: Duration = Duration::from_secs(1);
/// Early probes are at least this far apart.
pub const PROBE_GAP: Duration = Duration::from_secs(2);
/// How long a Connection suspected lost is probed before it is given up.
pub const RECOVERY_GRACE: Duration = Duration::from_secs(10);

/// Whether a Connection's server is still there, by how long it has said
/// nothing while requests waited.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Loss {
    Live,
    /// Silent for the loss limit: probed for [`RECOVERY_GRACE`].
    Suspected,
    /// Silent for the loss limit and the grace period: cut it.
    Lost,
}

/// How a live Connection's server answers. Pushed with the Connection state;
/// meaningful only while the Connection is up.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnectionHealth {
    Normal,
    /// Answers take [`SLOW_REPLY`] or longer.
    Slow,
    /// A request has had no answer for [`UNRESPONSIVE_AFTER`]; the transport
    /// has not failed (yet).
    Unresponsive,
}

/// The requests waiting for an answer and the last answer's round trip.
#[derive(Debug, Default)]
pub struct HealthTracker {
    /// When each request still waiting for its answer was sent, oldest first.
    /// The server answers global requests in order.
    waiting: VecDeque<Instant>,
    last_reply: Option<Duration>,
    last_probe: Option<Instant>,
    /// When the server last answered.
    last_answer: Option<Instant>,
    /// Silence that makes the Connection suspected lost; `None` (keepalives
    /// off) never does.
    loss_limit: Option<Duration>,
}

impl HealthTracker {
    /// A tracker that suspects the Connection lost after `limit` of silence
    /// while a request waits ([`Self::loss`]).
    pub fn with_loss_limit(limit: Duration) -> Self {
        Self {
            loss_limit: Some(limit),
            ..Self::default()
        }
    }

    /// A request that wants an answer left (a keepalive or an early probe).
    pub fn sent(&mut self, now: Instant) {
        self.waiting.push_back(now);
    }

    /// The oldest waiting request was answered. An answer that ends an
    /// unresponsive spell says nothing about the link's speed, so it leaves
    /// no round trip behind: the Connection is back to normal.
    pub fn answered(&mut self, now: Instant) {
        let Some(sent) = self.waiting.pop_front() else {
            return;
        };
        let rtt = now.saturating_duration_since(sent);
        self.last_reply = (rtt < UNRESPONSIVE_AFTER).then_some(rtt);
        self.last_answer = Some(now);
    }

    /// Since when the server has said nothing while a request waited.
    fn silent_since(&self) -> Option<Instant> {
        let oldest = *self.waiting.front()?;
        Some(self.last_answer.map_or(oldest, |answer| answer.max(oldest)))
    }

    /// When the Connection becomes suspected lost and lost, if the silence
    /// goes on.
    fn loss_deadlines(&self) -> Option<(Instant, Instant)> {
        let suspected = self.silent_since()? + self.loss_limit?;
        Some((suspected, suspected + RECOVERY_GRACE))
    }

    pub fn loss(&self, now: Instant) -> Loss {
        match self.loss_deadlines() {
            Some((_, lost)) if now >= lost => Loss::Lost,
            Some((suspected, _)) if now >= suspected => Loss::Suspected,
            _ => Loss::Live,
        }
    }

    /// Whether to probe a Connection suspected lost now: at once, then
    /// [`PROBE_GAP`] apart.
    pub fn take_grace_probe(&mut self, now: Instant) -> bool {
        let due = self.loss(now) == Loss::Suspected
            && self
                .last_probe
                .is_none_or(|last| now.saturating_duration_since(last) >= PROBE_GAP);
        if due {
            self.last_probe = Some(now);
        }
        due
    }

    pub fn health(&self, now: Instant) -> ConnectionHealth {
        let waited = self
            .waiting
            .front()
            .map(|sent| now.saturating_duration_since(*sent));
        if waited.is_some_and(|waited| waited >= UNRESPONSIVE_AFTER) {
            ConnectionHealth::Unresponsive
        } else if waited.is_some_and(|waited| waited >= SLOW_REPLY)
            || self.last_reply.is_some_and(|rtt| rtt >= SLOW_REPLY)
        {
            ConnectionHealth::Slow
        } else {
            ConnectionHealth::Normal
        }
    }

    /// When [`Self::health`] or [`Self::loss`] changes next with no other
    /// call in between.
    pub fn next_change(&self, now: Instant) -> Option<Instant> {
        let sent = *self.waiting.front()?;
        let (suspected, lost) = self.loss_deadlines().unzip();
        [
            Some(sent + SLOW_REPLY),
            Some(sent + UNRESPONSIVE_AFTER),
            suspected,
            lost,
        ]
        .into_iter()
        .flatten()
        .filter(|at| *at > now)
        .min()
    }

    /// Whether to send a probe for input waiting for its echo now: none is
    /// waiting already and the last one was at least [`PROBE_GAP`] ago.
    pub fn take_probe(&mut self, now: Instant) -> bool {
        let due = self.waiting.is_empty()
            && self
                .last_probe
                .is_none_or(|last| now.saturating_duration_since(last) >= PROBE_GAP);
        if due {
            self.last_probe = Some(now);
        }
        due
    }
}

/// Typed input of one Terminal waiting for output: after [`ECHO_WAIT`] it
/// asks for one early probe, then none until output arrives.
#[derive(Debug, Default)]
pub struct EchoWait {
    since: Option<Instant>,
    probed: bool,
}

impl EchoWait {
    pub fn input(&mut self, now: Instant) {
        if self.since.is_none() {
            self.since = Some(now);
            self.probed = false;
        }
    }

    pub fn output(&mut self) {
        self.since = None;
    }

    /// When to probe, unless already done for this input.
    pub fn probe_at(&self) -> Option<Instant> {
        self.since
            .filter(|_| !self.probed)
            .map(|since| since + ECHO_WAIT)
    }

    pub fn probed(&mut self) {
        self.probed = true;
    }
}

/// A Connection's [`HealthTracker`], shared with its SSH handler (which
/// reports scheduled keepalives) and pushed to watchers. It probes a
/// Connection suspected lost and cuts its transport once lost.
#[derive(Debug)]
pub(crate) struct HealthMonitor {
    tracker: Mutex<HealthTracker>,
    state: watch::Sender<ConnectionHealth>,
    wake: Notify,
    /// Keepalives are on for this Connection; without them nothing probes.
    probes: bool,
    /// Cuts the Connection's transport.
    cut: Arc<LinkCut>,
    /// The Connection, to probe while it is suspected lost (set once it is
    /// shared, [`Self::watch_over`]).
    connection: OnceLock<Weak<Connection>>,
}

impl HealthMonitor {
    /// A monitor and the task that moves its state on with time, which ends
    /// once the returned sender is dropped (with the Connection).
    /// `loss_limit` is the silence that makes the Connection suspected lost
    /// (keepalives on); `cut` cuts its transport once lost.
    pub(crate) fn start(
        loss_limit: Option<Duration>,
        cut: Arc<LinkCut>,
    ) -> (Arc<Self>, oneshot::Sender<()>) {
        let monitor = Arc::new(Self {
            tracker: Mutex::new(
                loss_limit.map_or_else(HealthTracker::default, HealthTracker::with_loss_limit),
            ),
            state: watch::Sender::new(ConnectionHealth::Normal),
            wake: Notify::new(),
            probes: loss_limit.is_some(),
            cut,
            connection: OnceLock::new(),
        });
        let (stop, mut stopped) = oneshot::channel::<()>();
        let task = Arc::clone(&monitor);
        tokio::spawn(async move {
            loop {
                let next = task.update();
                let sleep = async {
                    match next {
                        Some(at) => tokio::time::sleep_until(at).await,
                        None => std::future::pending().await,
                    }
                };
                tokio::select! {
                    _ = &mut stopped => return,
                    () = sleep => {}
                    () = task.wake.notified() => {}
                }
            }
        });
        (monitor, stop)
    }

    fn tracker(&self) -> std::sync::MutexGuard<'_, HealthTracker> {
        self.tracker.lock_or_recover()
    }

    /// Probes `connection` while it is suspected lost.
    pub(crate) fn watch_over(&self, connection: Weak<Connection>) {
        let _ = self.connection.set(connection);
    }

    /// Publishes the current state, probes or cuts a Connection suspected
    /// lost; returns when to look again.
    fn update(&self) -> Option<Instant> {
        let now = Instant::now();
        let mut tracker = self.tracker();
        self.state.send_if_modified(|state| {
            let health = tracker.health(now);
            std::mem::replace(state, health) != health
        });
        let next = tracker.next_change(now);
        match tracker.loss(now) {
            Loss::Live => next,
            Loss::Suspected => {
                if tracker.take_grace_probe(now) {
                    if let Some(connection) = self.connection.get().and_then(Weak::upgrade) {
                        log::info!("connection suspected lost; probing it");
                        tracker.sent(now);
                        tokio::spawn(async move { connection.ping().await });
                    }
                }
                let probe = now + PROBE_GAP;
                Some(next.map_or(probe, |next| next.min(probe)))
            }
            Loss::Lost => {
                if !self.cut.is_cut() {
                    log::warn!("connection lost: no answer through the grace period");
                    self.cut.cut();
                }
                None
            }
        }
    }

    pub(crate) fn sent(&self) {
        self.tracker().sent(Instant::now());
        self.wake.notify_one();
    }

    pub(crate) fn answered(&self) {
        self.tracker().answered(Instant::now());
        self.wake.notify_one();
    }

    /// Whether an early probe should go out now; counts it as sent if so.
    pub(crate) fn take_probe(&self) -> bool {
        if !self.probes {
            return false;
        }
        let now = Instant::now();
        let mut tracker = self.tracker();
        let due = tracker.take_probe(now);
        if due {
            tracker.sent(now);
        }
        drop(tracker);
        if due {
            self.wake.notify_one();
        }
        due
    }

    pub(crate) fn watch(&self) -> watch::Receiver<ConnectionHealth> {
        self.state.subscribe()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ms(n: u64) -> Duration {
        Duration::from_millis(n)
    }

    #[test]
    fn a_fresh_connection_is_normal() {
        let tracker = HealthTracker::default();
        assert_eq!(tracker.health(Instant::now()), ConnectionHealth::Normal);
        assert_eq!(tracker.next_change(Instant::now()), None);
    }

    #[test]
    fn a_waiting_request_turns_slow_then_unresponsive() {
        let start = Instant::now();
        let mut tracker = HealthTracker::default();
        tracker.sent(start);
        assert_eq!(tracker.health(start + ms(100)), ConnectionHealth::Normal);
        assert_eq!(tracker.next_change(start + ms(100)), Some(start + ms(500)));
        assert_eq!(tracker.health(start + ms(500)), ConnectionHealth::Slow);
        assert_eq!(tracker.next_change(start + ms(500)), Some(start + ms(3000)));
        assert_eq!(
            tracker.health(start + ms(3000)),
            ConnectionHealth::Unresponsive
        );
        assert_eq!(tracker.next_change(start + ms(3000)), None);
    }

    #[test]
    fn a_slow_answer_keeps_the_connection_slow_until_a_quick_one() {
        let start = Instant::now();
        let mut tracker = HealthTracker::default();
        tracker.sent(start);
        tracker.answered(start + ms(800));
        assert_eq!(tracker.health(start + ms(900)), ConnectionHealth::Slow);
        tracker.sent(start + ms(5000));
        tracker.answered(start + ms(5040));
        assert_eq!(tracker.health(start + ms(5040)), ConnectionHealth::Normal);
    }

    #[test]
    fn the_answer_ending_an_unresponsive_spell_brings_it_back_to_normal() {
        let start = Instant::now();
        let mut tracker = HealthTracker::default();
        tracker.sent(start);
        tracker.sent(start + ms(2000));
        assert_eq!(
            tracker.health(start + ms(10_000)),
            ConnectionHealth::Unresponsive
        );
        tracker.answered(start + ms(10_000));
        // The next one waited 8 s as well.
        assert_eq!(
            tracker.health(start + ms(10_000)),
            ConnectionHealth::Unresponsive
        );
        tracker.answered(start + ms(10_001));
        assert_eq!(tracker.health(start + ms(10_001)), ConnectionHealth::Normal);
    }

    #[test]
    fn an_answer_with_nothing_waiting_changes_nothing() {
        let mut tracker = HealthTracker::default();
        tracker.answered(Instant::now());
        assert_eq!(tracker.health(Instant::now()), ConnectionHealth::Normal);
    }

    #[test]
    fn early_probes_wait_for_the_last_answer_and_keep_their_distance() {
        let start = Instant::now();
        let mut tracker = HealthTracker::default();
        assert!(tracker.take_probe(start));
        tracker.sent(start);
        assert!(!tracker.take_probe(start + ms(100)), "one is waiting");
        tracker.answered(start + ms(50));
        assert!(!tracker.take_probe(start + ms(1000)), "too soon");
        assert!(tracker.take_probe(start + ms(2000)));
    }

    #[test]
    fn a_silent_server_is_suspected_lost_then_lost_after_the_grace_period() {
        let start = Instant::now();
        let mut tracker = HealthTracker::with_loss_limit(ms(3000));
        assert_eq!(tracker.loss(start), Loss::Live);
        tracker.sent(start);
        tracker.sent(start + ms(1000));
        assert_eq!(tracker.loss(start + ms(2999)), Loss::Live);
        assert_eq!(
            tracker.next_change(start + ms(2999)),
            Some(start + ms(3000))
        );
        assert_eq!(tracker.loss(start + ms(3000)), Loss::Suspected);
        assert_eq!(
            tracker.next_change(start + ms(3000)),
            Some(start + ms(3000) + RECOVERY_GRACE)
        );
        assert_eq!(tracker.loss(start + ms(3000) + RECOVERY_GRACE), Loss::Lost);
    }

    #[test]
    fn an_answer_within_the_grace_period_keeps_the_connection() {
        let start = Instant::now();
        let mut tracker = HealthTracker::with_loss_limit(ms(3000));
        tracker.sent(start);
        tracker.sent(start + ms(1000));
        tracker.sent(start + ms(2000));
        assert_eq!(tracker.loss(start + ms(8000)), Loss::Suspected);
        tracker.answered(start + ms(8000));
        // Requests sent during the silence are still waiting, but the
        // server has spoken: the clock starts again from its answer.
        assert_eq!(tracker.loss(start + ms(8000)), Loss::Live);
        assert_eq!(
            tracker.loss(start + ms(8000) + RECOVERY_GRACE),
            Loss::Suspected
        );
        tracker.answered(start + ms(8001));
        tracker.answered(start + ms(8002));
        assert_eq!(tracker.loss(start + ms(60_000)), Loss::Live);
    }

    #[test]
    fn without_a_loss_limit_nothing_is_ever_lost() {
        let start = Instant::now();
        let mut tracker = HealthTracker::default();
        tracker.sent(start);
        assert_eq!(tracker.loss(start + ms(3_600_000)), Loss::Live);
        assert_eq!(tracker.next_change(start + ms(3000)), None);
    }

    #[test]
    fn grace_probes_go_out_only_while_suspected_and_keep_their_distance() {
        let start = Instant::now();
        let mut tracker = HealthTracker::with_loss_limit(ms(3000));
        tracker.sent(start);
        assert!(!tracker.take_grace_probe(start + ms(1000)), "not suspected");
        assert!(tracker.take_grace_probe(start + ms(3000)));
        assert!(!tracker.take_grace_probe(start + ms(4000)), "too soon");
        assert!(tracker.take_grace_probe(start + ms(3000) + PROBE_GAP));
    }

    #[test]
    fn input_waiting_for_its_echo_probes_once() {
        let start = Instant::now();
        let mut echo = EchoWait::default();
        assert_eq!(echo.probe_at(), None);
        echo.input(start);
        echo.input(start + ms(300));
        assert_eq!(echo.probe_at(), Some(start + ECHO_WAIT));
        echo.probed();
        assert_eq!(echo.probe_at(), None);
        echo.input(start + ms(2000));
        assert_eq!(echo.probe_at(), None, "still the same wait");
        echo.output();
        echo.input(start + ms(3000));
        assert_eq!(echo.probe_at(), Some(start + ms(3000) + ECHO_WAIT));
    }
}
