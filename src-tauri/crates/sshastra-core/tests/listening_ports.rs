//! Listening port discovery: the probe's output from each tool it falls back
//! to parses into the same ports, and in Docker the echo server's port is
//! found and one click's rule reaches it.

mod support;

use sshastra_core::forward::{parse_listening_ports, ListeningPort, PortDiscovery};

fn port(port: u16, addresses: &[&str], processes: &[&str], target: &str) -> ListeningPort {
    ListeningPort {
        port,
        addresses: addresses.iter().map(|a| (*a).to_owned()).collect(),
        processes: processes.iter().map(|p| (*p).to_owned()).collect(),
        target: target.to_owned(),
    }
}

fn ports(output: &str) -> Vec<ListeningPort> {
    match parse_listening_ports(output.as_bytes()) {
        PortDiscovery::Ports { ports } => ports,
        PortDiscovery::Unavailable => panic!("expected ports from {output:?}"),
    }
}

#[test]
fn ss_output_gives_each_port_its_addresses_and_programs() {
    let output = "@@ss
State  Recv-Q Send-Q   Local Address:Port  Peer Address:Port Process
LISTEN 0      128            0.0.0.0:22         0.0.0.0:*     users:((\"sshd\",pid=1,fd=3))
LISTEN 0      4096     127.0.0.53%lo:53         0.0.0.0:*     users:((\"systemd-resolve\",pid=600,fd=14))
LISTEN 0      511                  *:80               *:*     users:((\"nginx\",pid=12,fd=6),(\"nginx\",pid=11,fd=6))
LISTEN 0      128               [::]:22            [::]:*
LISTEN 0      244          [::1]:5432            [::]:*     users:((\"postgres\",pid=70,fd=7))
";
    assert_eq!(
        ports(output),
        [
            port(22, &["0.0.0.0", "::"], &["sshd"], "127.0.0.1"),
            port(53, &["127.0.0.53"], &["systemd-resolve"], "127.0.0.53"),
            port(80, &["*"], &["nginx"], "127.0.0.1"),
            port(5432, &["::1"], &["postgres"], "::1"),
        ]
    );
}

#[test]
fn linux_netstat_output_parses_with_and_without_program_names() {
    let output = "@@netstat
Active Internet connections (only servers)
Proto Recv-Q Send-Q Local Address           Foreign Address         State       PID/Program name
tcp        0      0 0.0.0.0:22              0.0.0.0:*               LISTEN      1/sshd
tcp        0      0 10.0.0.5:3306           0.0.0.0:*               LISTEN      -
tcp        0      0 127.0.0.1:8000          0.0.0.0:*               LISTEN      812/Web Content
tcp6       0      0 :::22                   :::*                    LISTEN      -
";
    assert_eq!(
        ports(output),
        [
            port(22, &["0.0.0.0", "::"], &["sshd"], "127.0.0.1"),
            port(3306, &["10.0.0.5"], &[], "10.0.0.5"),
            port(8000, &["127.0.0.1"], &["Web Content"], "127.0.0.1"),
        ]
    );
}

#[test]
fn bsd_netstat_takes_program_names_from_lsof() {
    let output = "@@netstat
Active Internet connections (including servers)
Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)
tcp4       0      0  *.22                   *.*                    LISTEN
tcp6       0      0  ::1.631                *.*                    LISTEN
tcp46      0      0  *.5000                 *.*                    LISTEN
tcp4       0      0  192.168.1.4.55011      17.57.144.1.5223       ESTABLISHED
@@lsof
COMMAND    PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
ControlCe  512 me    10u  IPv6 0x1234567890abcdef      0t0  TCP *:5000 (LISTEN)
ControlCe  512 me    11u  IPv4 0x1234567890abcdee      0t0  TCP *:5000 (LISTEN)
";
    assert_eq!(
        ports(output),
        [
            port(22, &["0.0.0.0"], &[], "127.0.0.1"),
            port(631, &["::1"], &[], "::1"),
            port(5000, &["*"], &["ControlCe"], "127.0.0.1"),
        ]
    );
}

#[test]
fn lsof_alone_gives_ports_and_programs() {
    let output = "@@none
@@lsof
COMMAND    PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
postgres   700 me    7u  IPv6 0x1      0t0  TCP [::1]:5432 (LISTEN)
postgres   700 me    8u  IPv4 0x2      0t0  TCP 127.0.0.1:5432 (LISTEN)
node       901 me   20u  IPv4 0x3      0t0  TCP *:3000 (LISTEN)
";
    assert_eq!(
        ports(output),
        [
            port(3000, &["0.0.0.0"], &["node"], "127.0.0.1"),
            port(5432, &["::1", "127.0.0.1"], &["postgres"], "127.0.0.1"),
        ]
    );
}

#[test]
fn freebsd_sockstat_output_parses() {
    let output = "@@sockstat
USER     COMMAND    PID   FD  PROTO  LOCAL ADDRESS         FOREIGN ADDRESS
root     sshd       834   4   tcp6   *:22                  *:*
root     sshd       834   5   tcp4   *:22                  *:*
www      httpd      900   3   tcp4   127.0.0.1:8080        *:*
";
    assert_eq!(
        ports(output),
        [
            port(22, &["::", "0.0.0.0"], &["sshd"], "127.0.0.1"),
            port(8080, &["127.0.0.1"], &["httpd"], "127.0.0.1"),
        ]
    );
}

#[test]
fn proc_net_tcp_lists_only_listening_sockets() {
    let output = "@@proc
  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1001 1 0
   1: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1002 1 0
   2: 0100007F:1F90 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 1003 1 0
  sl  local_address                         remote_address                        st tx_queue rx_queue
   0: 00000000000000000000000001000000:1538 00000000000000000000000000000000:0000 0A 00000000:00000000
   1: 00000000000000000000000000000000:0016 00000000000000000000000000000000:0000 0A 00000000:00000000
";
    assert_eq!(
        ports(output),
        [
            port(22, &["0.0.0.0", "::"], &[], "127.0.0.1"),
            port(5432, &["::1"], &[], "::1"),
            port(8080, &["127.0.0.1"], &[], "127.0.0.1"),
        ]
    );
}

#[test]
fn a_system_without_any_tool_is_unavailable() {
    assert_eq!(
        parse_listening_ports(b"@@none\n"),
        PortDiscovery::Unavailable
    );
    assert_eq!(parse_listening_ports(b""), PortDiscovery::Unavailable);
    assert_eq!(
        parse_listening_ports(b"'sh' is not recognized as an internal or external command"),
        PortDiscovery::Unavailable
    );
}

#[test]
fn a_tool_that_lists_nothing_gives_no_ports() {
    assert_eq!(
        ports("@@ss\nState Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n"),
        []
    );
}

mod docker {
    use std::net::TcpListener as StdListener;
    use std::sync::Arc;
    use std::time::Duration;

    use sshastra_core::forward::{
        listening_ports, ForwardId, ForwardKind, PortDiscovery, PortForward, PortForwarder,
    };
    use sshastra_core::hosts::{Host, HostAuth, HostId};
    use sshastra_core::known_hosts::KnownHosts;
    use sshastra_core::ssh::{
        BoxFuture, ConnectionManager, HostKeyDecision, HostKeyPrompt, PasswordPrompt, Prompter,
        Secret,
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    use super::support::{self, Service, Sshd};

    struct Trusting(&'static str);

    impl Prompter for Trusting {
        fn confirm_host_key(&self, _: HostKeyPrompt) -> BoxFuture<'_, HostKeyDecision> {
            Box::pin(async { HostKeyDecision::SaveAndTrust })
        }
        fn password(&self, _: PasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
            Box::pin(async move { Some(Secret::new(self.0)) })
        }
    }

    fn host(id: &str, address: &str, port: u16, sshd: &Sshd) -> Host {
        Host {
            id: HostId::from(id.to_owned()),
            name: id.into(),
            tags: Vec::new(),
            icon: None,
            detected_os: None,
            color: None,
            address: address.into(),
            port,
            user: sshd.user.into(),
            auth: HostAuth::Password,
            jump_host: None,
            terminal_scheme: None,
            identities_only: false,
            forward_agent: false,
            forward_x11: false,
            allow_legacy_algorithms: false,
            open_on_startup: false,
            agent_access: Default::default(),
            proxy: Default::default(),
            keepalive_seconds: None,
            post_login_commands: Vec::new(),
            terminal_charset: None,
            terminal_backspace: None,
            default_directory: None,
            group_id: None,
            forwards: Vec::new(),
            bookmarks: Vec::new(),
            open_ssh_source: None,
            durable_terminal: false,
            in_terminal_downloads: Default::default(),
            notes: String::new(),
            elevated_files: false,
            port_knock: None,
            terminal: Default::default(),
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_echo_servers_port_is_found_and_one_click_forwards_it_to_the_same_local_port() {
        let Some(sshd) = support::sshd(Service::Jump) else {
            return;
        };
        let (echo_host, echo_port) = support::ECHO;
        if StdListener::bind(("127.0.0.1", echo_port)).is_err() {
            panic!("this machine already uses port {echo_port}, which the test forwards to");
        }
        let dir = tempfile::tempdir().unwrap();
        let manager = ConnectionManager::new(KnownHosts::new(dir.path().join("known_hosts")));
        let jump = host("jump", &sshd.host, sshd.port, &sshd);
        let echo = host("echo", echo_host, 22, &sshd);
        let connection = manager
            .connect_through(&[jump], &echo, Arc::new(Trusting(sshd.password)))
            .await
            .unwrap();

        let PortDiscovery::Ports { ports } = listening_ports(&connection).await.unwrap() else {
            panic!("the echo server's system has ss");
        };
        let found = ports
            .iter()
            .find(|p| p.port == echo_port)
            .unwrap_or_else(|| panic!("port {echo_port} among {ports:?}"));
        assert_eq!(found.target, "127.0.0.1");
        assert!(
            ports.iter().any(|p| p.port == 22),
            "sshd's port among {ports:?}"
        );

        // What one click saves: a plain local rule to the same port number.
        let rule = PortForward {
            id: ForwardId::from("listening".to_owned()),
            label: String::new(),
            auto_start: false,
            on_demand: false,
            kind: ForwardKind::Local {
                bind_address: "127.0.0.1".into(),
                bind_port: found.port,
                remote_host: found.target.clone(),
                remote_port: found.port,
            },
        };
        let forwarder = PortForwarder::new();
        forwarder
            .start(Arc::clone(&connection), &echo.id, &rule)
            .await
            .unwrap();

        let mut socket = TcpStream::connect(("127.0.0.1", echo_port)).await.unwrap();
        socket.write_all(b"listening").await.unwrap();
        let mut back = [0; 9];
        tokio::time::timeout(Duration::from_secs(10), socket.read_exact(&mut back))
            .await
            .expect("the echo came back in time")
            .unwrap();
        assert_eq!(&back, b"listening");
        forwarder.stop(&rule.id);
    }
}
