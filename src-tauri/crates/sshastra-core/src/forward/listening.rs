//! Listening port discovery: which TCP ports a Host listens on and which
//! programs own them, so the Port forwards tab can forward one with a click.
//!
//! One bounded command ([`PROBE`]) runs the first tool the Host has (`ss`,
//! `netstat`, `/proc/net/tcp` on Linux; `sockstat` on FreeBSD; `netstat`
//! plus `lsof` elsewhere) under the C locale and marks its output with the
//! tool's name; [`parse_listening_ports`] turns that into [`ListeningPort`]s.

use std::collections::BTreeMap;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::time::Duration;

use serde::Serialize;

use crate::ssh::{shell_quote, Connection, ExecError, ExecLimits};

/// Prints `@@<tool>` and the tool's output for the first tool that works,
/// `@@none` when none does. On macOS and other BSDs `lsof` adds the program
/// names `netstat` leaves out (for the user's own programs only).
const PROBE: &str = r#"LC_ALL=C; export LC_ALL
try() { t=$1; shift; o=$("$@" 2>/dev/null) || return 1; [ -n "$o" ] || return 1; printf '@@%s\n%s\n' "$t" "$o"; }
case $(uname -s 2>/dev/null) in
Linux)
  try ss ss -ltnp || try netstat netstat -lntp || try netstat netstat -lnt \
    || try proc sh -c 'cat /proc/net/tcp && { cat /proc/net/tcp6 2>/dev/null || true; }' || echo @@none ;;
FreeBSD|DragonFly)
  try sockstat sockstat -46l -P tcp || try netstat netstat -an -p tcp || echo @@none ;;
*)
  try netstat netstat -an -p tcp || echo @@none
  try lsof lsof -nP -iTCP -sTCP:LISTEN ;;
esac
exit 0"#;

const LIMITS: ExecLimits = ExecLimits::within(Duration::from_secs(5));

/// A TCP port the Host listens on, on one or more of its addresses.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListeningPort {
    pub port: u16,
    /// Where it listens, as the tool showed it without brackets or an
    /// interface suffix: `0.0.0.0` / `::` / `*` (every address), a loopback
    /// or an interface address. In the order found, without repeats.
    pub addresses: Vec<String>,
    /// The programs that own it, when the tool could tell (often only the
    /// user's own programs).
    pub processes: Vec<String>,
    /// The address a local forward should reach it at, as the server sees
    /// it: a loopback where the port listens on one, else its address.
    pub target: String,
}

/// What a probe found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum PortDiscovery {
    /// The ports, by number.
    Ports { ports: Vec<ListeningPort> },
    /// The Host has none of the tools, or is not a POSIX system.
    Unavailable,
}

/// Runs the probe on `connection` (within 5 s).
pub async fn listening_ports(connection: &Connection) -> Result<PortDiscovery, ExecError> {
    let output = connection
        .exec(&format!("sh -c {}", shell_quote(PROBE)), LIMITS)
        .await?;
    if output.status != 0 {
        return Ok(PortDiscovery::Unavailable);
    }
    Ok(parse_listening_ports(&output.stdout))
}

/// One listening socket a tool reported.
struct Socket {
    address: String,
    port: u16,
    process: Option<String>,
}

/// Parses the probe's output (pure).
pub fn parse_listening_ports(output: &[u8]) -> PortDiscovery {
    let text = String::from_utf8_lossy(output);
    let mut sections: Vec<(&str, Vec<Socket>)> = Vec::new();
    for line in text.lines() {
        if let Some(tool) = line.strip_prefix("@@") {
            sections.push((tool.trim(), Vec::new()));
            continue;
        }
        let Some((tool, sockets)) = sections.last_mut() else {
            continue;
        };
        let socket = match *tool {
            "ss" => ss_line(line),
            "netstat" => netstat_line(line),
            "lsof" => lsof_line(line),
            "sockstat" => sockstat_line(line),
            "proc" => proc_line(line),
            _ => None,
        };
        sockets.extend(socket);
    }
    let known = |tool: &str| matches!(tool, "ss" | "netstat" | "lsof" | "sockstat" | "proc");
    if !sections.iter().any(|(tool, _)| known(tool)) {
        return PortDiscovery::Unavailable;
    }
    // `lsof` sees only the user's own programs: it names ports another tool
    // found, and lists ports itself only when it is the only tool.
    let names_only = sections
        .iter()
        .any(|(tool, _)| known(tool) && *tool != "lsof");
    let mut by_port: BTreeMap<u16, (Vec<String>, Vec<String>)> = BTreeMap::new();
    let lsof_last = |(tool, _): &(&str, Vec<Socket>)| *tool == "lsof";
    sections.sort_by_key(|section| lsof_last(section));
    for (tool, sockets) in sections {
        for socket in sockets {
            let entry = if tool == "lsof" && names_only {
                match by_port.get_mut(&socket.port) {
                    Some(entry) => entry,
                    None => continue,
                }
            } else {
                let entry = by_port.entry(socket.port).or_default();
                push_new(&mut entry.0, socket.address);
                entry
            };
            if let Some(process) = socket.process {
                push_new(&mut entry.1, process);
            }
        }
    }
    let ports = by_port
        .into_iter()
        .map(|(port, (addresses, processes))| ListeningPort {
            port,
            target: forward_target(&addresses),
            addresses,
            processes,
        })
        .collect();
    PortDiscovery::Ports { ports }
}

fn push_new(list: &mut Vec<String>, item: String) {
    if !list.contains(&item) {
        list.push(item);
    }
}

/// Where a local forward reaches a port listening on `addresses`: the IPv4
/// loopback when it listens on every IPv4 address, else a loopback it listens
/// on, else its first address.
fn forward_target(addresses: &[String]) -> String {
    let is = |wanted: &[&str]| addresses.iter().any(|a| wanted.contains(&a.as_str()));
    if is(&["0.0.0.0", "*"]) {
        return "127.0.0.1".to_owned();
    }
    if let Some(loopback) = addresses
        .iter()
        .find(|a| a.parse::<Ipv4Addr>().is_ok_and(|ip| ip.is_loopback()))
    {
        return loopback.clone();
    }
    if is(&["::", "::1"]) {
        return "::1".to_owned();
    }
    addresses
        .first()
        .cloned()
        .unwrap_or_else(|| "127.0.0.1".to_owned())
}

/// `[::1]:22`, `127.0.0.53%lo:53`, `*:80`, `:::22` or (BSD, `separator`
/// `.`) `::1.631` split into a clean address and the port.
fn split_address(text: &str, separator: char) -> Option<(String, u16)> {
    let (address, port) = text.rsplit_once(separator)?;
    let port = port.parse().ok()?;
    let address = address.trim_start_matches('[').trim_end_matches(']');
    let address = address.split('%').next().unwrap_or(address);
    if address.is_empty() {
        return None;
    }
    Some((address.to_owned(), port))
}

/// A BSD-style `*` made precise by the socket's family (`tcp4`, `IPv6`…).
fn wildcard_for(address: String, family: &str) -> String {
    if address != "*" {
        return address;
    }
    let family = family.to_ascii_lowercase();
    if family.ends_with("46") {
        address
    } else if family.ends_with('4') {
        "0.0.0.0".to_owned()
    } else if family.ends_with('6') {
        "::".to_owned()
    } else {
        address
    }
}

/// `LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))`
fn ss_line(line: &str) -> Option<Socket> {
    let fields: Vec<&str> = line.split_whitespace().collect();
    if fields.first() != Some(&"LISTEN") {
        return None;
    }
    let (address, port) = split_address(fields.get(3)?, ':')?;
    let process = line
        .split_once("users:((\"")
        .and_then(|(_, rest)| rest.split_once('"'))
        .map(|(name, _)| name.to_owned());
    Some(Socket {
        address,
        port,
        process,
    })
}

/// Linux: `tcp 0 0 0.0.0.0:22 0.0.0.0:* LISTEN 1/sshd`; BSD:
/// `tcp4 0 0 *.22 *.* LISTEN`.
fn netstat_line(line: &str) -> Option<Socket> {
    let fields: Vec<&str> = line.split_whitespace().collect();
    let proto = *fields.first()?;
    if !proto.starts_with("tcp") || fields.get(5) != Some(&"LISTEN") {
        return None;
    }
    // Linux ends the address with `:port`, BSD with `.port`.
    let local = fields.get(3)?;
    let separator = if local.rfind(':') > local.rfind('.') {
        ':'
    } else {
        '.'
    };
    let (address, port) = split_address(local, separator)?;
    let process = fields
        .get(6..)
        .map(|rest| rest.join(" "))
        .and_then(|program| {
            program
                .split_once('/')
                .map(|(_, name)| name.trim().to_owned())
        })
        .filter(|name| !name.is_empty());
    Some(Socket {
        address: wildcard_for(address, proto),
        port,
        process,
    })
}

/// `postgres 700 me 7u IPv6 0x1 0t0 TCP [::1]:5432 (LISTEN)`
fn lsof_line(line: &str) -> Option<Socket> {
    let fields: Vec<&str> = line.split_whitespace().collect();
    if fields.last() != Some(&"(LISTEN)") || fields.len() < 4 {
        return None;
    }
    let (address, port) = split_address(fields[fields.len() - 2], ':')?;
    Some(Socket {
        address: wildcard_for(address, fields.get(4)?),
        port,
        process: Some(fields[0].to_owned()),
    })
}

/// `root sshd 834 4 tcp4 *:22 *:*`
fn sockstat_line(line: &str) -> Option<Socket> {
    let fields: Vec<&str> = line.split_whitespace().collect();
    let proto = fields.get(4)?;
    if !proto.starts_with("tcp") || fields.get(6) != Some(&"*:*") {
        return None;
    }
    let (address, port) = split_address(fields.get(5)?, ':')?;
    Some(Socket {
        address: wildcard_for(address, proto),
        port,
        process: Some(fields.get(1)?.to_string()),
    })
}

/// `0: 0100007F:1F90 00000000:0000 0A …`: little-endian hex address, hex
/// port, state `0A` = listening.
fn proc_line(line: &str) -> Option<Socket> {
    let fields: Vec<&str> = line.split_whitespace().collect();
    if fields.get(3) != Some(&"0A") {
        return None;
    }
    let (hex, port) = fields.get(1)?.split_once(':')?;
    let port = u16::from_str_radix(port, 16).ok()?;
    let words = (0..hex.len() / 8)
        .map(|i| u32::from_str_radix(hex.get(i * 8..i * 8 + 8)?, 16).ok())
        .collect::<Option<Vec<u32>>>()?;
    let address = match words.as_slice() {
        [v4] => Ipv4Addr::from(v4.swap_bytes()).to_string(),
        [a, b, c, d] => {
            let mut bytes = [0; 16];
            for (i, word) in [a, b, c, d].into_iter().enumerate() {
                bytes[i * 4..i * 4 + 4].copy_from_slice(&word.to_le_bytes());
            }
            Ipv6Addr::from(bytes).to_string()
        }
        _ => return None,
    };
    Some(Socket {
        address,
        port,
        process: None,
    })
}
