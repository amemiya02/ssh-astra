//! Ports the server listens on for us (`tcpip-forward`, as for `ssh -R`).
//! Every connection the server accepts there arrives as a `forwarded-tcpip`
//! channel in the client Handler, which routes it by address and port to the
//! [`RemoteListener`] that asked for it.

use crate::util::MutexExt;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::{Arc, Mutex};

use russh::client::Msg;
use russh::ChannelStream;
use tokio::sync::mpsc;

use super::Connection;

type Incoming = mpsc::UnboundedSender<ChannelStream<Msg>>;

/// One port the server listens on for a [`RemoteListener`].
struct Route {
    id: u64,
    /// The bind address as requested.
    address: String,
    tx: Incoming,
}

#[derive(Default)]
struct Table {
    next_id: u64,
    /// By port: the same port may be listened on at several addresses.
    ports: HashMap<u32, Vec<Route>>,
}

/// Where the `forwarded-tcpip` channels for each address and port the server
/// listens on go. Shared by a Connection and its Handler.
#[derive(Clone, Default)]
pub(super) struct Routes(Arc<Mutex<Table>>);

impl Routes {
    fn lock(&self) -> std::sync::MutexGuard<'_, Table> {
        self.0.lock_or_recover()
    }

    /// Where a channel the server opened for `address:port` goes, if anyone
    /// listens there (see [`owner`]).
    pub(super) fn route(&self, address: &str, port: u32) -> Option<Incoming> {
        let table = self.lock();
        let open: Vec<&Route> = table
            .ports
            .get(&port)?
            .iter()
            .filter(|route| !route.tx.is_closed())
            .collect();
        let addresses: Vec<&str> = open.iter().map(|route| route.address.as_str()).collect();
        owner(&addresses, address).map(|i| open[i].tx.clone())
    }

    fn insert(&self, address: &str, port: u32, tx: Incoming) -> u64 {
        let mut table = self.lock();
        let id = table.next_id;
        table.next_id += 1;
        table.ports.entry(port).or_default().push(Route {
            id,
            address: address.to_owned(),
            tx,
        });
        id
    }

    fn remove(&self, port: u32, id: u64) {
        let mut table = self.lock();
        if let Some(routes) = table.ports.get_mut(&port) {
            routes.retain(|route| route.id != id);
            if routes.is_empty() {
                table.ports.remove(&port);
            }
        }
    }
}

/// What a bind address stands for, so differently written ones compare.
#[derive(PartialEq)]
enum Bound {
    /// Every interface: blank, `*`, `0.0.0.0`, `::`.
    Any,
    /// `localhost`, `127.0.0.1` or `::1`.
    Loopback,
    /// One address (IP in canonical form) or name (lower case).
    At(String),
}

fn bare(address: &str) -> String {
    let address = address.trim();
    let address = address
        .strip_prefix('[')
        .and_then(|a| a.strip_suffix(']'))
        .unwrap_or(address);
    address.to_ascii_lowercase()
}

fn bound(address: &str) -> Bound {
    let address = bare(address);
    match address.as_str() {
        "" | "*" => Bound::Any,
        "localhost" => Bound::Loopback,
        _ => match address.parse::<IpAddr>() {
            Ok(ip) if ip == Ipv4Addr::UNSPECIFIED || ip == Ipv6Addr::UNSPECIFIED => Bound::Any,
            Ok(ip) if ip == Ipv4Addr::LOCALHOST || ip == Ipv6Addr::LOCALHOST => Bound::Loopback,
            Ok(ip) => Bound::At(ip.to_string()),
            Err(_) => Bound::At(address),
        },
    }
}

/// Which of the bind addresses listening on one port owns a connection the
/// server reported for `reported`. Servers may write the address differently
/// from the request (`127.0.0.1` for `localhost`, `0.0.0.0` or the interface
/// the connection came in on for a wildcard), so: the same spelling first,
/// then an equivalent address, then the only listener on the port, then the
/// only wildcard one. `None` when that leaves no single owner.
pub(crate) fn owner(listening: &[&str], reported: &str) -> Option<usize> {
    let only = |matches: Vec<usize>| (matches.len() == 1).then(|| matches[0]);
    let matching = |test: &dyn Fn(&str) -> bool| -> Vec<usize> {
        (0..listening.len())
            .filter(|&i| test(listening[i]))
            .collect()
    };
    let spelled = bare(reported);
    let exact = matching(&|address| bare(address) == spelled);
    if !exact.is_empty() {
        return only(exact);
    }
    let reported = bound(reported);
    let equivalent = matching(&|address| bound(address) == reported);
    if !equivalent.is_empty() {
        return only(equivalent);
    }
    if listening.len() == 1 {
        return Some(0);
    }
    only(matching(&|address| bound(address) == Bound::Any))
}

/// A port the server listens on for this Connection. Dropping it asks the
/// server to stop listening; it keeps its Connection open until then.
pub(crate) struct RemoteListener {
    connection: Arc<Connection>,
    address: String,
    port: u32,
    route: u64,
    incoming: mpsc::UnboundedReceiver<ChannelStream<Msg>>,
}

impl RemoteListener {
    /// The next connection the server accepted on the port; `None` once the
    /// Connection is gone.
    pub(crate) async fn accept(&mut self) -> Option<ChannelStream<Msg>> {
        self.incoming.recv().await
    }

    /// The port the server listens on: the one asked for, or the one it
    /// chose when asked for port 0.
    pub(crate) fn port(&self) -> u16 {
        u16::try_from(self.port).unwrap_or(0)
    }

    pub(crate) fn connection(&self) -> &Arc<Connection> {
        &self.connection
    }
}

impl Drop for RemoteListener {
    fn drop(&mut self) {
        self.connection.routes.remove(self.port, self.route);
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let connection = Arc::clone(&self.connection);
        let (address, port) = (std::mem::take(&mut self.address), self.port);
        runtime.spawn(async move {
            let _ = connection.handle.cancel_tcpip_forward(address, port).await;
        });
    }
}

impl Connection {
    /// Asks the server to listen on `address:port` and hand every connection
    /// it accepts there to the returned listener (`tcpip-forward`).
    /// `russh::Error::RequestDenied` if the server refuses (port taken, not
    /// allowed, ...).
    pub(crate) async fn listen_remote(
        self: &Arc<Self>,
        address: &str,
        port: u16,
    ) -> Result<RemoteListener, russh::Error> {
        let granted = self.handle.tcpip_forward(address, u32::from(port)).await?;
        // Port 0 lets the server choose; it then says which.
        let port = if port == 0 { granted } else { u32::from(port) };
        let (tx, incoming) = mpsc::unbounded_channel();
        let route = self.routes.insert(address, port, tx);
        Ok(RemoteListener {
            connection: Arc::clone(self),
            address: address.to_owned(),
            port,
            route,
            incoming,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::owner;

    #[test]
    fn the_only_listener_on_a_port_gets_its_connections_whatever_address_is_reported() {
        assert_eq!(owner(&["localhost"], "localhost"), Some(0));
        assert_eq!(owner(&["localhost"], "127.0.0.1"), Some(0));
        assert_eq!(owner(&["10.0.0.5"], "web-01"), Some(0));
    }

    #[test]
    fn listeners_on_one_port_are_told_apart_by_their_address() {
        let listening = ["127.0.0.1", "127.0.0.2"];
        assert_eq!(owner(&listening, "127.0.0.1"), Some(0));
        assert_eq!(owner(&listening, "127.0.0.2"), Some(1));
        assert_eq!(owner(&listening, "10.9.9.9"), None);
    }

    #[test]
    fn an_address_reported_in_another_spelling_still_finds_its_listener() {
        let listening = ["localhost", "10.0.0.5"];
        assert_eq!(owner(&listening, "127.0.0.1"), Some(0));
        assert_eq!(owner(&listening, "::1"), Some(0));
        assert_eq!(owner(&listening, "LOCALHOST"), Some(0));
        assert_eq!(owner(&listening, "10.0.0.5"), Some(1));

        let listening = ["::1", "fd00::5"];
        assert_eq!(owner(&listening, "[0:0:0:0:0:0:0:1]"), Some(0));
        assert_eq!(owner(&listening, "FD00:0::5"), Some(1));
    }

    #[test]
    fn a_wildcard_listener_takes_what_no_specific_one_owns() {
        let listening = ["", "127.0.0.1"];
        assert_eq!(owner(&listening, "0.0.0.0"), Some(0));
        assert_eq!(owner(&listening, "::"), Some(0));
        assert_eq!(owner(&listening, "*"), Some(0));
        // The server may report the interface the connection came in on.
        assert_eq!(owner(&listening, "192.168.1.9"), Some(0));
        assert_eq!(owner(&listening, "127.0.0.1"), Some(1));
    }

    #[test]
    fn an_exact_spelling_wins_over_an_equivalent_one() {
        let listening = ["localhost", "127.0.0.1"];
        assert_eq!(owner(&listening, "127.0.0.1"), Some(1));
        assert_eq!(owner(&listening, "localhost"), Some(0));
        // Equivalent to both and spelled like neither: nobody can tell.
        assert_eq!(owner(&listening, "::1"), None);
    }
}
