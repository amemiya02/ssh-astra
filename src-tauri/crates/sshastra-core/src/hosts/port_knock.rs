//! A Host's port knocking sequence (version 33): ports to knock on, in
//! order, before this computer opens the SSH connection to the Host
//! (`ssh::port_knock` sends them).

use serde::{Deserialize, Serialize};

use super::HostStoreError;

/// The most ports one sequence knocks on.
pub const MAX_KNOCK_PORTS: usize = 16;
/// The longest wait after each knock, in milliseconds.
pub const MAX_KNOCK_DELAY_MS: u32 = 5000;
/// The wait after each knock when the Host sets none.
pub const DEFAULT_KNOCK_DELAY_MS: u32 = 200;

/// The ports to knock on, in order, and the wait after each knock (also
/// after the last, before the SSH connection opens).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortKnock {
    pub ports: Vec<KnockPort>,
    #[serde(default = "default_delay")]
    pub delay_ms: u32,
}

fn default_delay() -> u32 {
    DEFAULT_KNOCK_DELAY_MS
}

/// One knock: a TCP connection attempt or one UDP datagram to `port`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnockPort {
    pub port: u16,
    #[serde(default)]
    pub protocol: KnockProtocol,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum KnockProtocol {
    #[default]
    Tcp,
    Udp,
}

impl PortKnock {
    /// The sequence as the Host form gives it: `None` (and an empty list)
    /// knocks on nothing; port 0, too many ports or too long a wait are
    /// refused.
    pub(crate) fn normalize(knock: Option<Self>) -> Result<Option<Self>, HostStoreError> {
        let Some(knock) = knock.filter(|knock| !knock.ports.is_empty()) else {
            return Ok(None);
        };
        if !knock.valid() {
            return Err(HostStoreError::Invalid("portKnock"));
        }
        Ok(Some(knock))
    }

    /// What a damaged file holds that [`Self::normalize`] would refuse is
    /// dropped as a whole: a partial sequence never opens the port.
    pub(crate) fn retain_valid(knock: &mut Option<Self>) {
        if knock.as_ref().is_some_and(|knock| !knock.valid()) {
            *knock = None;
        }
    }

    fn valid(&self) -> bool {
        !self.ports.is_empty()
            && self.ports.len() <= MAX_KNOCK_PORTS
            && self.ports.iter().all(|knock| knock.port != 0)
            && self.delay_ms <= MAX_KNOCK_DELAY_MS
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn knock(ports: &[u16], delay_ms: u32) -> PortKnock {
        PortKnock {
            ports: ports
                .iter()
                .map(|&port| KnockPort {
                    port,
                    protocol: KnockProtocol::Tcp,
                })
                .collect(),
            delay_ms,
        }
    }

    #[test]
    fn an_empty_sequence_knocks_on_nothing() {
        assert_eq!(PortKnock::normalize(Some(knock(&[], 100))).unwrap(), None);
        assert_eq!(PortKnock::normalize(None).unwrap(), None);
    }

    #[test]
    fn a_sequence_is_kept_in_order() {
        let sequence = knock(&[7000, 8000, 9000], 300);
        assert_eq!(
            PortKnock::normalize(Some(sequence.clone())).unwrap(),
            Some(sequence)
        );
    }

    #[test]
    fn port_zero_too_many_ports_or_too_long_a_wait_are_refused() {
        let too_many: Vec<u16> = (1..=MAX_KNOCK_PORTS as u16 + 1).collect();
        for refused in [
            knock(&[7000, 0], 100),
            knock(&too_many, 100),
            knock(&[7000], MAX_KNOCK_DELAY_MS + 1),
        ] {
            assert!(matches!(
                PortKnock::normalize(Some(refused)),
                Err(HostStoreError::Invalid("portKnock"))
            ));
        }
    }

    #[test]
    fn the_wait_and_protocol_have_defaults_in_the_file() {
        let read: PortKnock =
            serde_json::from_str(r#"{"ports":[{"port":7000},{"port":8000,"protocol":"udp"}]}"#)
                .unwrap();
        assert_eq!(read.delay_ms, DEFAULT_KNOCK_DELAY_MS);
        assert_eq!(read.ports[0].protocol, KnockProtocol::Tcp);
        assert_eq!(read.ports[1].protocol, KnockProtocol::Udp);
        assert_eq!(
            serde_json::to_value(&read).unwrap(),
            serde_json::json!({
                "ports": [{ "port": 7000, "protocol": "tcp" }, { "port": 8000, "protocol": "udp" }],
                "delayMs": 200,
            })
        );
    }

    #[test]
    fn a_damaged_sequence_is_dropped_whole() {
        let mut damaged = Some(knock(&[7000, 0, 9000], 100));
        PortKnock::retain_valid(&mut damaged);
        assert_eq!(damaged, None);
        let mut fine = Some(knock(&[7000], 100));
        PortKnock::retain_valid(&mut fine);
        assert!(fine.is_some());
    }
}
