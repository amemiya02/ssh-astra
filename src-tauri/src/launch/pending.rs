use std::collections::VecDeque;
use std::sync::Mutex;

use super::LaunchRequest;

pub(super) const MAX_PENDING_LAUNCHES: usize = 16;

#[derive(Default)]
pub(crate) struct PendingLaunches(Mutex<Pending>);

#[derive(Default)]
struct Pending {
    requests: VecDeque<(Option<String>, LaunchRequest)>,
    ready: bool,
    activation_pending: bool,
}

impl PendingLaunches {
    /// Keeps only parsed requests. A plain second launch still requests activation.
    pub(super) fn forward(&self, requests: impl IntoIterator<Item = LaunchRequest>) -> bool {
        let mut pending = self.0.lock().unwrap();
        for request in requests {
            if pending.requests.len() == MAX_PENDING_LAUNCHES {
                pending.requests.pop_front();
            }
            pending.requests.push_back((None, request));
        }
        let was_pending = std::mem::replace(&mut pending.activation_pending, true);
        pending.ready && !was_pending
    }

    pub(super) fn ready(&self) -> bool {
        let mut pending = self.0.lock().unwrap();
        pending.ready = true;
        std::mem::take(&mut pending.activation_pending)
    }

    pub(super) fn take_activation(&self) -> bool {
        std::mem::take(&mut self.0.lock().unwrap().activation_pending)
    }

    /// Binds unclaimed requests to the same window the native launch activates.
    pub(super) fn target_for_activation(&self, label: &str) -> bool {
        let mut pending = self.0.lock().unwrap();
        let mut has_requests = false;
        for (owner, _) in &mut pending.requests {
            if owner.get_or_insert_with(|| label.to_owned()) == label {
                has_requests = true;
            }
        }
        has_requests
    }

    pub(super) fn take(&self, label: &str) -> Vec<LaunchRequest> {
        let mut pending = self.0.lock().unwrap();
        let mut requests = Vec::new();
        for (owner, request) in std::mem::take(&mut pending.requests) {
            if owner.as_deref() == Some(label) {
                requests.push(request);
            } else {
                pending.requests.push_back((owner, request));
            }
        }
        requests
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::launch::ssh_link;

    fn parse(link: &str, local_user: Option<&str>) -> Option<LaunchRequest> {
        let target = ssh_link::parse(link, local_user)?;
        Some(LaunchRequest::Link { target })
    }

    #[test]
    fn cold_launches_survive_readiness_and_only_the_target_window_can_drain_them() {
        let launches = PendingLaunches::default();
        let first = || parse("ssh://u:sensitive@one.test", None).unwrap();
        let second = || parse("ssh://u@two.test", None).unwrap();

        assert!(!launches.forward([first(), second()]));
        assert!(launches.take("main").is_empty());
        assert!(launches.ready());
        assert!(!launches.take_activation());
        assert!(launches.target_for_activation("main"));
        assert!(!launches.target_for_activation("other"));
        assert!(launches.take("other").is_empty());
        assert_eq!(launches.take("main"), [first(), second()]);
        assert!(launches.take("main").is_empty());
    }

    #[test]
    fn ready_launches_coalesce_activation_without_losing_requests() {
        let launches = PendingLaunches::default();
        let link = || parse("ssh://u@one.test", None).unwrap();
        assert!(!launches.ready());
        assert!(launches.forward([]));
        assert!(!launches.forward([link()]));
        assert!(launches.take_activation());
        assert!(!launches.take_activation());
        assert!(launches.target_for_activation("main"));
        assert!(launches.forward([link()]));
        assert!(launches.take_activation());
        assert!(launches.target_for_activation("other"));
        assert_eq!(launches.take("other"), [link()]);
        assert_eq!(launches.take("main"), [link()]);
    }

    #[test]
    fn overflowing_the_inbox_keeps_recent_requests_in_order() {
        let launches = PendingLaunches::default();
        let link = |index| parse(&format!("ssh://u@host-{index}.test"), None).unwrap();
        launches.forward((0..=MAX_PENDING_LAUNCHES).map(link));
        launches.target_for_activation("main");
        let queued = launches.take("main");
        assert_eq!(
            queued,
            (1..=MAX_PENDING_LAUNCHES).map(link).collect::<Vec<_>>()
        );
    }

    #[test]
    fn every_kind_of_request_waits_for_its_window() {
        let launches = PendingLaunches::default();
        let open = || LaunchRequest::OpenHost { host: "web".into() };
        let snippet = || LaunchRequest::RunSnippet {
            snippet: "deploy".into(),
            host: None,
        };
        launches.forward([open(), snippet()]);
        assert!(launches.ready());
        assert!(launches.target_for_activation("main"));
        assert_eq!(launches.take("main"), [open(), snippet()]);
    }
}
