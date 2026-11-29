//! Routes a live Terminal to one renderer and fences its output during a tab move.
//!
//! While a tab moves, its Terminals' output goes to no renderer: it stays in
//! each Terminal's [`OutputBuffer`], and whichever renderer ends up with the
//! Terminal (the new Window, or the old one if the move fails) receives it from
//! the output offset its screen has reached. Other messages that arrive
//! meanwhile are held with the offset they follow, so they keep their place.

use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::json;
use sshastra_core::monitor::{ResourceInterval, ResourceSections};
use sshastra_core::terminal::{ConnectionState, OutputBuffer, OutputFlow, TerminalEvent};
use tauri::ipc::{Channel, InvokeResponseBody};
use tokio::sync::{oneshot, watch, Mutex as AsyncMutex};

use crate::prompts::{PromptEndpoint, PromptRequest};

const MAX_PENDING_BYTES: usize = 1024 * 1024;
const MAX_PENDING_MESSAGES: usize = 4096;
/// Output after the fence beyond this ends the move. A Terminal pauses at
/// `OutputFlow::HIGH_WATER` unacknowledged bytes, so a move reaches this only if
/// something else feeds it; it stays clear of the buffer's capacity by more
/// than any one output chunk, so all of it can still be replayed.
const MAX_MOVE_OUTPUT: usize = 768 * 1024;
const _: () = assert!(
    MAX_MOVE_OUTPUT > OutputFlow::HIGH_WATER + 64 * 1024
        && MAX_MOVE_OUTPUT + 256 * 1024 <= OutputBuffer::CAPACITY
);
/// Replayed output goes out in messages of at most this size.
const REPLAY_CHUNK: usize = 64 * 1024;

pub(crate) type MoveResult = watch::Sender<Option<bool>>;

#[derive(Clone)]
pub(crate) struct TerminalDelivery {
    pub(crate) webview: String,
    pub(crate) events: Channel<InvokeResponseBody>,
    pub(crate) prompts: Option<PromptEndpoint>,
}

pub(crate) struct TerminalRoute(Mutex<Route>);

pub(crate) struct Route {
    pub(crate) delivery: TerminalDelivery,
    buffer: OutputBuffer,
    /// The output offset after the last output routed, delivered or not.
    offset: u64,
    pending: Option<PendingMove>,
    running: bool,
    resource_subscription: Option<ActiveResources>,
    resource_channel: Arc<AsyncMutex<()>>,
    latency_subscription: Option<(u32, oneshot::Sender<()>)>,
    completion_listing: Option<(u32, oneshot::Sender<()>)>,
    review_changes: watch::Sender<()>,
}

pub(crate) struct ResourceSubscription {
    pub(crate) stopped: oneshot::Receiver<()>,
    pub(crate) channel: Arc<AsyncMutex<()>>,
    pub(crate) interval: watch::Receiver<ResourceInterval>,
    pub(crate) sections: watch::Receiver<ResourceSections>,
}

struct ActiveResources {
    id: u32,
    _stop: oneshot::Sender<()>,
    interval: watch::Sender<ResourceInterval>,
    sections: watch::Sender<ResourceSections>,
}

struct PendingMove {
    token: String,
    result: MoveResult,
    /// The output offset at the fence: the source's screen ends here.
    fence: u64,
    /// Messages after the fence, each with the output offset it follows.
    messages: Vec<(u64, InvokeResponseBody)>,
    bytes: usize,
}

impl TerminalRoute {
    /// `buffer` is the Terminal's own: everything sent as output must have been
    /// recorded there first, in the same order.
    pub(crate) fn new(delivery: TerminalDelivery, buffer: OutputBuffer) -> Arc<Self> {
        Arc::new(Self(Mutex::new(Route {
            delivery,
            buffer,
            offset: 0,
            pending: None,
            running: true,
            resource_subscription: None,
            resource_channel: Arc::default(),
            latency_subscription: None,
            completion_listing: None,
            review_changes: watch::Sender::new(()),
        })))
    }

    pub(crate) fn lock(&self) -> MutexGuard<'_, Route> {
        self.0.lock().unwrap()
    }

    pub(crate) fn send(&self, message: InvokeResponseBody) {
        self.lock().send(message);
    }

    pub(crate) fn connection_event(&self, event: &TerminalEvent) {
        let mut route = self.lock();
        match event {
            TerminalEvent::Connection(state) => {
                route.running =
                    matches!(state, ConnectionState::Connected | ConnectionState::Resumed);
                // Authentication prompts are bound to their originating Window. Leave a
                // reconnect that starts during the move entirely with the source.
                if !route.running {
                    route.stop_live_subscriptions();
                    route.invalidate_reviews();
                    route.abort();
                }
                if let Some(prompts) = &route.delivery.prompts {
                    let _ = prompts.channel.send(PromptRequest::Reconnect {
                        state: state.clone(),
                    });
                }
            }
            TerminalEvent::Exit { .. } => {
                route.running = false;
                route.stop_live_subscriptions();
                route.invalidate_reviews();
                route.abort();
            }
            _ => {}
        }
    }
}

impl Route {
    pub(crate) fn start_resources(
        &mut self,
        subscription: u32,
        interval: ResourceInterval,
        sections: ResourceSections,
    ) -> Option<ResourceSubscription> {
        if !self.running || self.pending.is_some() {
            return None;
        }
        let (stop, stopped) = oneshot::channel();
        let (update, interval) = watch::channel(interval);
        let (update_sections, sections) = watch::channel(sections);
        self.resource_subscription = Some(ActiveResources {
            id: subscription,
            _stop: stop,
            interval: update,
            sections: update_sections,
        });
        Some(ResourceSubscription {
            stopped,
            channel: Arc::clone(&self.resource_channel),
            interval,
            sections,
        })
    }

    /// The optional sections the next samples add, for the current subscription only.
    pub(crate) fn set_resource_sections(&self, subscription: u32, sections: ResourceSections) {
        if let Some(active) = self
            .resource_subscription
            .as_ref()
            .filter(|active| active.id == subscription)
        {
            let _ = active.sections.send(sections);
        }
    }

    pub(crate) fn set_resource_interval(&self, subscription: u32, interval: ResourceInterval) {
        if let Some(active) = self
            .resource_subscription
            .as_ref()
            .filter(|active| active.id == subscription)
        {
            let _ = active.interval.send(interval);
        }
    }

    pub(crate) fn stop_resource_subscription(&mut self, subscription: u32) {
        if self
            .resource_subscription
            .as_ref()
            .is_some_and(|active| active.id == subscription)
        {
            self.stop_resources();
        }
    }

    pub(crate) fn stop_resources(&mut self) {
        self.resource_subscription = None;
    }

    pub(crate) fn start_latency(&mut self, subscription: u32) -> Option<oneshot::Receiver<()>> {
        if !self.running || self.pending.is_some() {
            return None;
        }
        let (stop, stopped) = oneshot::channel();
        self.latency_subscription = Some((subscription, stop));
        Some(stopped)
    }

    pub(crate) fn stop_latency(&mut self, subscription: u32) {
        if self
            .latency_subscription
            .as_ref()
            .is_some_and(|(id, _)| *id == subscription)
        {
            self.latency_subscription = None;
        }
    }

    pub(crate) fn start_completion(&mut self, request: u32) -> Option<oneshot::Receiver<()>> {
        if !self.running || self.pending.is_some() {
            return None;
        }
        let (stop, stopped) = oneshot::channel();
        self.completion_listing = Some((request, stop));
        Some(stopped)
    }

    pub(crate) fn stop_completion(&mut self, request: u32) {
        if self
            .completion_listing
            .as_ref()
            .is_some_and(|(id, _)| *id == request)
        {
            self.completion_listing = None;
        }
    }

    pub(crate) fn stop_live_subscriptions(&mut self) {
        self.stop_resources();
        self.latency_subscription = None;
        self.completion_listing = None;
    }

    pub(crate) fn review_delivery(&self) -> Option<(TerminalDelivery, watch::Receiver<()>)> {
        (self.running && self.pending.is_none())
            .then(|| (self.delivery.clone(), self.review_changes.subscribe()))
    }

    pub(crate) fn invalidate_reviews(&self) {
        self.review_changes.send_replace(());
    }

    pub(crate) fn prepare(&mut self, token: &str, result: &MoveResult) -> bool {
        if !self.running || self.pending.is_some() {
            return false;
        }
        self.invalidate_reviews();
        let fence = json!({ "moveFence": token }).to_string();
        if self
            .delivery
            .events
            .send(InvokeResponseBody::Json(fence))
            .is_err()
        {
            return false;
        }
        self.stop_live_subscriptions();
        self.pending = Some(PendingMove {
            token: token.into(),
            result: result.clone(),
            fence: self.offset,
            messages: Vec::new(),
            bytes: 0,
        });
        true
    }

    pub(crate) fn prepared(&self, token: &str) -> bool {
        self.pending
            .as_ref()
            .is_some_and(|pending| pending.token == token)
    }

    /// Whether a renderer whose screen shows the output before `from` can take
    /// over: no output after it has been dropped from the buffer.
    pub(crate) fn can_resume_from(&self, from: u64) -> bool {
        self.buffer
            .between(from, self.offset)
            .is_ok_and(|replay| replay.missing == 0)
    }

    /// Makes `delivery` the renderer, sends it the output from `from` on with
    /// the messages held meanwhile, and returns how many output bytes that was:
    /// the new renderer acknowledges those, the old one never will.
    pub(crate) fn adopt(&mut self, delivery: TerminalDelivery, from: u64) -> usize {
        self.delivery = delivery;
        self.resume(from)
    }

    pub(crate) fn rollback(&mut self, token: &str) {
        if self.prepared(token) {
            self.resume_source();
        }
    }

    fn send(&mut self, message: InvokeResponseBody) {
        if let InvokeResponseBody::Raw(data) = &message {
            self.offset += data.len() as u64;
        }
        if let Some(pending) = &mut self.pending {
            match message {
                // Already in the buffer, from where it is replayed.
                InvokeResponseBody::Raw(_) => {
                    if self.offset - pending.fence > MAX_MOVE_OUTPUT as u64 {
                        self.abort();
                    }
                    return;
                }
                InvokeResponseBody::Json(json) => {
                    pending.bytes = pending.bytes.saturating_add(json.len());
                    if pending.bytes <= MAX_PENDING_BYTES
                        && pending.messages.len() < MAX_PENDING_MESSAGES
                    {
                        pending
                            .messages
                            .push((self.offset, InvokeResponseBody::Json(json)));
                        return;
                    }
                    self.abort();
                    let _ = self.delivery.events.send(InvokeResponseBody::Json(json));
                    return;
                }
            }
        }
        let _ = self.delivery.events.send(message);
    }

    fn abort(&mut self) {
        if let Some(pending) = &self.pending {
            pending.result.send_replace(Some(false));
        }
        self.resume_source();
    }

    /// The source keeps the Terminal: its screen ends at the fence.
    fn resume_source(&mut self) {
        if let Some(fence) = self.pending.as_ref().map(|pending| pending.fence) {
            self.resume(fence);
        }
    }

    fn resume(&mut self, from: u64) -> usize {
        let Some(pending) = self.pending.take() else {
            return 0;
        };
        let mut at = from;
        let mut replayed = 0;
        for (offset, message) in pending.messages {
            if offset > at {
                replayed += self.replay(at, offset);
                at = offset;
            }
            let _ = self.delivery.events.send(message);
        }
        if self.offset > at {
            replayed += self.replay(at, self.offset);
        }
        replayed
    }

    /// Sends the buffered output from `from` to `to` and returns its length.
    fn replay(&self, from: u64, to: u64) -> usize {
        let output = match self.buffer.between(from, to) {
            Ok(output) => output,
            Err(error) => {
                log::warn!("Terminal output could not be replayed: {error}");
                return 0;
            }
        };
        if output.missing > 0 {
            log::warn!(
                "{} Terminal output bytes were dropped before replay",
                output.missing
            );
        }
        for chunk in output.bytes.chunks(REPLAY_CHUNK) {
            let _ = self
                .delivery
                .events
                .send(InvokeResponseBody::Raw(chunk.to_vec()));
        }
        output.bytes.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc;

    fn renderer(
        name: &str,
    ) -> (
        TerminalDelivery,
        mpsc::UnboundedReceiver<InvokeResponseBody>,
    ) {
        let (send, receive) = mpsc::unbounded_channel();
        let events = Channel::new(move |message| {
            send.send(message).unwrap();
            Ok(())
        });
        (
            TerminalDelivery {
                webview: name.into(),
                events,
                prompts: None,
            },
            receive,
        )
    }

    fn output(receive: &mut mpsc::UnboundedReceiver<InvokeResponseBody>) -> Vec<u8> {
        match receive.try_recv().unwrap() {
            InvokeResponseBody::Raw(bytes) => bytes,
            InvokeResponseBody::Json(_) => panic!("expected terminal output"),
        }
    }

    #[test]
    fn sampling_ignores_stale_changes_but_ends_on_handoff_or_exit() {
        use sshastra_core::monitor::ResourceSection;
        use tokio::sync::oneshot::error::TryRecvError;

        let (source, _messages) = renderer("source");
        let route = TerminalRoute::new(source, OutputBuffer::new());
        let mut first = route
            .lock()
            .start_resources(1, ResourceInterval::default(), Default::default())
            .unwrap()
            .stopped;
        let mut second = route
            .lock()
            .start_resources(2, ResourceInterval::default(), Default::default())
            .unwrap();
        assert_eq!(first.try_recv(), Err(TryRecvError::Closed));
        route.lock().stop_resource_subscription(1);
        route
            .lock()
            .set_resource_interval(1, ResourceInterval::OneSecond);
        assert_eq!(second.stopped.try_recv(), Err(TryRecvError::Empty));
        assert_eq!(*second.interval.borrow(), ResourceInterval::TwoSeconds);
        route
            .lock()
            .set_resource_interval(2, ResourceInterval::FiveSeconds);
        assert_eq!(*second.interval.borrow(), ResourceInterval::FiveSeconds);
        let processes = ResourceSections::from(vec![ResourceSection::Processes]);
        route.lock().set_resource_sections(1, processes.clone());
        assert_eq!(*second.sections.borrow(), ResourceSections::default());
        route.lock().set_resource_sections(2, processes.clone());
        assert_eq!(*second.sections.borrow(), processes);

        let (result, _) = watch::channel(None);
        assert!(route.lock().prepare("move", &result));
        assert_eq!(second.stopped.try_recv(), Err(TryRecvError::Closed));
        assert!(route
            .lock()
            .start_resources(3, ResourceInterval::default(), Default::default())
            .is_none());

        route.lock().rollback("move");
        let mut third = route
            .lock()
            .start_resources(3, ResourceInterval::default(), Default::default())
            .unwrap()
            .stopped;
        route.connection_event(&TerminalEvent::Exit { code: Some(0) });
        assert_eq!(third.try_recv(), Err(TryRecvError::Closed));
        assert!(route
            .lock()
            .start_resources(4, ResourceInterval::default(), Default::default())
            .is_none());
    }

    #[test]
    fn latency_survives_a_stale_stop_but_ends_on_handoff_or_exit() {
        use tokio::sync::oneshot::error::TryRecvError;

        let (source, _messages) = renderer("source");
        let route = TerminalRoute::new(source, OutputBuffer::new());
        let mut first = route.lock().start_latency(1).unwrap();
        let mut second = route.lock().start_latency(2).unwrap();
        assert_eq!(first.try_recv(), Err(TryRecvError::Closed));
        route.lock().stop_latency(1);
        assert_eq!(second.try_recv(), Err(TryRecvError::Empty));

        let (result, _) = watch::channel(None);
        assert!(route.lock().prepare("move", &result));
        assert_eq!(second.try_recv(), Err(TryRecvError::Closed));
        assert!(route.lock().start_latency(3).is_none());

        route.lock().rollback("move");
        let mut third = route.lock().start_latency(3).unwrap();
        route.connection_event(&TerminalEvent::Exit { code: Some(0) });
        assert_eq!(third.try_recv(), Err(TryRecvError::Closed));
        assert!(route.lock().start_latency(4).is_none());
    }

    /// Records output the way a Terminal does: in its buffer, then on the route.
    fn out(route: &TerminalRoute, buffer: &OutputBuffer, bytes: &[u8]) {
        buffer.push(bytes);
        route.send(InvokeResponseBody::Raw(bytes.to_vec()));
    }

    fn json(receive: &mut mpsc::UnboundedReceiver<InvokeResponseBody>) -> String {
        match receive.try_recv().unwrap() {
            InvokeResponseBody::Json(json) => json,
            InvokeResponseBody::Raw(_) => panic!("expected a JSON message"),
        }
    }

    /// All output up to the next JSON message or the end of what was sent.
    fn output_run(receive: &mut mpsc::UnboundedReceiver<InvokeResponseBody>) -> Vec<u8> {
        let mut bytes = Vec::new();
        while let Ok(message) = receive.try_recv() {
            match message {
                InvokeResponseBody::Raw(data) => bytes.extend(data),
                InvokeResponseBody::Json(json) => panic!("unexpected {json}"),
            }
        }
        bytes
    }

    #[test]
    fn moving_a_terminal_sends_each_side_of_the_fence_to_one_window() {
        let (source, mut old) = renderer("source");
        let (target, mut new) = renderer("target");
        let buffer = OutputBuffer::new();
        let route = TerminalRoute::new(source, buffer.clone());
        let (result, _) = watch::channel(None);
        out(&route, &buffer, b"before");
        assert!(route.lock().prepare("move", &result));
        out(&route, &buffer, b"during");

        assert_eq!(output(&mut old), b"before");
        assert_eq!(json(&mut old), r#"{"moveFence":"move"}"#);
        assert!(old.try_recv().is_err());
        assert!(new.try_recv().is_err());

        // The new Window shows everything before offset 6 already.
        assert!(route.lock().can_resume_from(6));
        assert_eq!(route.lock().adopt(target, 6), b"during".len());
        out(&route, &buffer, b"after");
        assert_eq!(output_run(&mut new), b"duringafter");
        assert!(old.try_recv().is_err());
    }

    #[test]
    fn events_during_a_move_keep_their_place_in_the_output() {
        let (source, _old) = renderer("source");
        let (target, mut new) = renderer("target");
        let buffer = OutputBuffer::new();
        let route = TerminalRoute::new(source, buffer.clone());
        let (result, _) = watch::channel(None);
        out(&route, &buffer, b"seen");
        assert!(route.lock().prepare("move", &result));
        route.send(InvokeResponseBody::Json(r#"{"cwd":"/a"}"#.into()));
        out(&route, &buffer, b"ab");
        route.send(InvokeResponseBody::Json(r#"{"cwd":"/b"}"#.into()));
        out(&route, &buffer, b"cd");

        assert_eq!(route.lock().adopt(target, 4), 4);
        assert_eq!(json(&mut new), r#"{"cwd":"/a"}"#);
        assert_eq!(output(&mut new), b"ab");
        assert_eq!(json(&mut new), r#"{"cwd":"/b"}"#);
        assert_eq!(output_run(&mut new), b"cd");
    }

    #[test]
    fn a_new_window_can_resume_only_from_output_the_buffer_still_has() {
        let (source, _old) = renderer("source");
        let buffer = OutputBuffer::with_capacity(4);
        let route = TerminalRoute::new(source, buffer.clone());
        let (result, _) = watch::channel(None);
        out(&route, &buffer, b"abcdef");
        assert!(route.lock().prepare("move", &result));
        assert!(route.lock().can_resume_from(6));
        assert!(route.lock().can_resume_from(2));
        assert!(!route.lock().can_resume_from(1), "byte 1 was dropped");
        assert!(!route.lock().can_resume_from(7), "past the output");
    }

    #[test]
    fn a_closed_destination_or_output_overflow_resumes_the_source_in_order() {
        for overflow in [false, true] {
            let (source, mut old) = renderer("source");
            let buffer = OutputBuffer::new();
            let route = TerminalRoute::new(source, buffer.clone());
            let (result, state) = watch::channel(None);
            assert!(route.lock().prepare("move", &result));
            assert!(matches!(old.try_recv(), Ok(InvokeResponseBody::Json(_))));
            out(&route, &buffer, b"pending");

            let mut expected = b"pending".to_vec();
            if overflow {
                let chunk = vec![b'!'; 64 * 1024];
                while state.borrow().is_none() {
                    out(&route, &buffer, &chunk);
                    expected.extend(&chunk);
                }
                assert!(expected.len() > MAX_MOVE_OUTPUT);
            } else {
                route.lock().rollback("move");
            }
            out(&route, &buffer, b"live");
            expected.extend(b"live");
            assert_eq!(output_run(&mut old), expected);
        }
    }

    #[test]
    fn too_many_events_during_a_move_resume_the_source_in_order() {
        let (source, mut old) = renderer("source");
        let buffer = OutputBuffer::new();
        let route = TerminalRoute::new(source, buffer.clone());
        let (result, state) = watch::channel(None);
        assert!(route.lock().prepare("move", &result));
        assert!(matches!(old.try_recv(), Ok(InvokeResponseBody::Json(_))));
        out(&route, &buffer, b"x");
        for _ in 0..MAX_PENDING_MESSAGES {
            route.send(InvokeResponseBody::Json("{}".into()));
        }
        assert!(state.borrow().is_none());
        route.send(InvokeResponseBody::Json("{}".into()));
        assert_eq!(*state.borrow(), Some(false));
        assert_eq!(output(&mut old), b"x");
        for _ in 0..=MAX_PENDING_MESSAGES {
            assert_eq!(json(&mut old), "{}");
        }
        assert!(old.try_recv().is_err());
    }
}
