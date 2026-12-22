use super::*;

const FIRST: &[u8] = b"snapshot
cpu 10 0 20 70 0 0 0 0
cores 4
load 0.21 0.14 0.09
memory 8192 3072
swap 2048 1280
net eth0 1000 6000
net lo 50 60
uptime 30.00
disk 6000 1234 /
disk 9000 3456 /data/project files
end
";

const SECOND: &[u8] = b"snapshot
cpu 20 0 30 100 0 0 0 0
cores 4
load 0.31 0.14 0.09
memory 8192 4096
swap 2048 1280
net eth0 1520 6500
net eth1 400 500
uptime 32.00
disk 6000 1234 /
end
";

fn parsed(frame: &[u8]) -> Sample {
    match parse_frame(frame).unwrap() {
        Frame::Snapshot(sample) => *sample,
        Frame::Unsupported => panic!("expected snapshot"),
    }
}

#[test]
fn parses_current_resources_and_calculates_rates_from_consecutive_samples() {
    let first = parsed(FIRST);
    let initial = first.snapshot(None);
    assert_eq!(initial.cores, 4);
    assert_eq!(initial.cpu_percent, None);
    assert_eq!(initial.load, [0.21, 0.14, 0.09]);
    assert_eq!(
        initial.memory,
        Usage {
            used: 5_242_880,
            total: 8_388_608
        }
    );
    assert_eq!(
        initial.swap,
        Usage {
            used: 786_432,
            total: 2_097_152
        }
    );
    assert_eq!(initial.disks[1].mount, "/data/project files");
    assert_eq!(
        initial.disks[1].usage,
        Usage {
            used: 3_538_944,
            total: 9_216_000
        }
    );
    assert_eq!(initial.network.len(), 1);
    assert_eq!(initial.network[0].receive_rate, None);

    let next = parsed(SECOND).snapshot(Some(&first));
    assert_eq!(next.uptime_seconds, 32.0);
    assert_eq!(next.cpu_percent, Some(40.0));
    assert_eq!(next.network[0].receive_rate, Some(260.0));
    assert_eq!(next.network[0].send_rate, Some(250.0));
    assert_eq!(next.network[1].receive_rate, None);
}

#[test]
fn treats_missing_proc_as_unsupported_and_rejects_bad_or_excessive_payloads() {
    assert!(matches!(
        parse_frame(b"unsupported\nend\n"),
        Some(Frame::Unsupported)
    ));
    assert!(parse_frame(b"unsupported\nextra\nend\n").is_none());
    assert!(parse_frame(&FIRST[..FIRST.len() - 2]).is_none());
    for replacement in [
        ("cores 4", "cores 0"),
        ("cores 4", "cores 4\ncores 4"),
        ("memory 8192 3072", "memory 8192 8193"),
        ("memory 8192 3072", "memory 18446744073709551615 3072"),
        ("uptime 30.00", "uptime NaN"),
        ("disk 6000 1234 /", "disk 6000 1234 \x1b[H/"),
        (
            "net eth0 1000 6000",
            "net eth0 1000 6000\nnet eth0 1000 6000",
        ),
    ] {
        let frame = std::str::from_utf8(FIRST)
            .unwrap()
            .replace(replacement.0, replacement.1);
        assert!(parse_frame(frame.as_bytes()).is_none(), "{frame}");
    }
    assert!(parse_frame(&vec![b' '; MAX_FRAME_BYTES + 1]).is_none());
}

#[test]
fn uses_no_rate_after_a_counter_resets_or_uptime_restarts() {
    let first = parsed(FIRST);
    let reset = std::str::from_utf8(SECOND)
        .unwrap()
        .replace("eth0 1520 6500", "eth0 123 500");
    let snapshot = parsed(reset.as_bytes()).snapshot(Some(&first));
    assert_eq!(snapshot.network[0].receive_rate, None);
    assert_eq!(snapshot.network[0].send_rate, None);

    let restarted = std::str::from_utf8(SECOND)
        .unwrap()
        .replace("uptime 32.00", "uptime 1.00");
    let snapshot = parsed(restarted.as_bytes()).snapshot(Some(&first));
    assert_eq!(snapshot.network[0].receive_rate, None);
    assert_eq!(snapshot.cpu_percent, None);
}

#[tokio::test(start_paused = true)]
async fn changing_the_interval_reschedules_from_the_previous_request() {
    let (set_interval, mut interval) = watch::channel(ResourceInterval::default());
    let started = Instant::now();
    let next_sample = async {
        wait_for_sample(started, &mut interval).await;
        started.elapsed()
    };
    let updates = async {
        tokio::time::sleep(Duration::from_secs(1)).await;
        set_interval.send(ResourceInterval::FiveSeconds).unwrap();
        tokio::time::sleep(Duration::from_millis(1500)).await;
        set_interval.send(ResourceInterval::OneSecond).unwrap();
    };
    let (elapsed, ()) = tokio::join!(next_sample, updates);
    assert_eq!(elapsed, Duration::from_millis(2500));
}

/// A checkout on Windows may give the script files CRLF line endings, which a
/// Host's shell refuses. `.gitattributes` keeps them at LF.
#[test]
fn the_sampler_has_unix_line_endings_on_every_system() {
    assert!(!SAMPLER.contains('\r'));
}

#[test]
fn uses_the_detected_system_and_leaves_the_rest_to_the_sampler() {
    for os in [DetectedOs::Linux, DetectedOs::Debian, DetectedOs::Nixos] {
        assert_eq!(
            ResourceSystem::detected(Some(os)),
            Some(ResourceSystem::Linux)
        );
    }
    assert_eq!(
        ResourceSystem::detected(Some(DetectedOs::Macos)),
        Some(ResourceSystem::Macos)
    );
    assert_eq!(
        ResourceSystem::detected(Some(DetectedOs::Freebsd)),
        Some(ResourceSystem::Freebsd)
    );
    assert_eq!(ResourceSystem::detected(Some(DetectedOs::Unknown)), None);
    assert_eq!(ResourceSystem::detected(None), None);
}

/// Runs the real sampler for one sample with the system tools replaced by
/// recorded outputs. Each stub answers only in the C locale, and the test
/// itself runs in another one, so the sampler must fix the locale.
#[cfg(unix)]
mod recorded {
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;
    use std::process::{Command, Stdio};

    use super::*;

    pub const MACOS_SYSCTL: &str = include_str!("fixtures/macos/sysctl.txt");
    pub const MACOS_VM_STAT: &str = include_str!("fixtures/macos/vm_stat.txt");
    pub const MACOS_IOSTAT: &str = include_str!("fixtures/macos/iostat.txt");
    pub const MACOS_DF: &str = include_str!("fixtures/macos/df.txt");
    pub const MACOS_NETSTAT: &str = include_str!("fixtures/macos/netstat.txt");
    pub const FREEBSD_SYSCTL: &str = include_str!("fixtures/freebsd/sysctl.txt");
    pub const FREEBSD_SWAPINFO: &str = include_str!("fixtures/freebsd/swapinfo.txt");
    pub const FREEBSD_DF: &str = include_str!("fixtures/freebsd/df.txt");
    pub const FREEBSD_NETSTAT: &str = include_str!("fixtures/freebsd/netstat.txt");

    pub fn macos() -> Vec<(&'static str, String)> {
        vec![
            ("sysctl", MACOS_SYSCTL.into()),
            ("vm_stat", MACOS_VM_STAT.into()),
            ("iostat", MACOS_IOSTAT.into()),
            ("df", MACOS_DF.into()),
            ("netstat", MACOS_NETSTAT.into()),
            ("date", "1795961123\n".into()),
        ]
    }

    pub fn freebsd() -> Vec<(&'static str, String)> {
        vec![
            ("sysctl", FREEBSD_SYSCTL.into()),
            ("swapinfo", FREEBSD_SWAPINFO.into()),
            ("df", FREEBSD_DF.into()),
            ("netstat", FREEBSD_NETSTAT.into()),
            ("date", "1795904000\n".into()),
        ]
    }

    pub fn replaced(
        mut tools: Vec<(&'static str, String)>,
        tool: &str,
        from: &str,
        to: &str,
    ) -> Vec<(&'static str, String)> {
        let (_, output) = tools.iter_mut().find(|(name, _)| *name == tool).unwrap();
        assert!(output.contains(from), "{from:?} not in {tool}");
        *output = output.replace(from, to);
        tools
    }

    pub fn sample(system: Option<&str>, tools: &[(&str, String)]) -> Vec<u8> {
        sample_with(SAMPLER, system, tools, b"\n")
    }

    pub fn sample_with(
        script: &str,
        system: Option<&str>,
        tools: &[(&str, String)],
        request: &[u8],
    ) -> Vec<u8> {
        let dir = tempfile::tempdir().unwrap();
        stub_tools(dir.path(), tools);
        let mut child = Command::new("/bin/sh")
            .arg("-c")
            .arg(script)
            .arg("sshastra-resource-sampler")
            .args(system)
            .env("PATH", format!("{}:/usr/bin:/bin", dir.path().display()))
            .env("LC_ALL", "de_DE.UTF-8")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(request).unwrap();
        child.wait_with_output().unwrap().stdout
    }

    /// Writes a stub per tool that prints its recorded output, or, for an
    /// output that is itself a script (`#!`), runs that script.
    fn stub_tools(dir: &std::path::Path, tools: &[(&str, String)]) {
        for (name, output) in tools {
            let stub = dir.join(name);
            let script = if output.starts_with("#!") {
                output.clone()
            } else {
                let recorded = dir.join(format!("{name}.out"));
                std::fs::write(&recorded, output).unwrap();
                format!(
                    "#!/bin/sh\n[ \"$LC_ALL\" = C ] || exit 3\n/bin/cat '{}'\n",
                    recorded.display()
                )
            };
            std::fs::write(&stub, script).unwrap();
            std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    /// A tool that fails with `message` on stderr, or, given `then`, fails
    /// only when its arguments contain `when` and otherwise prints `then`.
    pub fn failing(message: &str, when: Option<(&str, &str)>) -> String {
        let fail = format!("/bin/cat >&2 <<'EOF'\n{message}EOF\nexit 1\n");
        let checked = "#!/bin/sh\n[ \"$LC_ALL\" = C ] || exit 3\n";
        match when {
            None => format!("{checked}{fail}"),
            Some((argument, then)) => format!(
                "{checked}case \"$*\" in *{argument}*)\n{fail};;\nesac\n/bin/cat <<'EOF'\n{then}EOF\n"
            ),
        }
    }

    /// The lines one optional section's report prints, run with nothing but
    /// the stubbed tools and awk on the PATH, so a tool left out is missing
    /// even where the machine running the test has it.
    pub fn section(call: &str, tools: &[(&str, String)]) -> Vec<u8> {
        let dir = tempfile::tempdir().unwrap();
        stub_tools(dir.path(), tools);
        let awk = ["/usr/bin/awk", "/bin/awk"]
            .into_iter()
            .find(|path| std::path::Path::new(path).exists())
            .unwrap();
        std::os::unix::fs::symlink(awk, dir.path().join("awk")).unwrap();
        let script = format!(
            "{}\nLC_ALL=C\nexport LC_ALL\n{call}\n",
            include_str!("sections.sh")
        );
        let output = Command::new("/bin/sh")
            .arg("-c")
            .arg(script)
            .env("PATH", dir.path())
            .env("LC_ALL", "de_DE.UTF-8")
            .stdin(Stdio::null())
            .output()
            .unwrap();
        output.stdout
    }

    /// Only the process listing, through the real script, as the core reads it.
    pub fn processes(system: &str, tools: &[(&str, String)]) -> Vec<(u32, ProcessSample)> {
        let script = format!(
            "{}\nLC_ALL=C\nexport LC_ALL\nsystem=$1\nsample_processes\n",
            include_str!("processes.sh")
        );
        let output = sample_with(&script, Some(system), tools, b"");
        output
            .split(|&byte| byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| {
                let fields = line.strip_prefix(b"proc ").expect("a proc line");
                process_line(&String::from_utf8_lossy(fields))
                    .unwrap_or_else(|| panic!("{}", String::from_utf8_lossy(line)))
            })
            .collect()
    }

    pub fn snapshot(system: Option<&str>, tools: &[(&str, String)]) -> Sample {
        let frame = sample(system, tools);
        match parse_frame(&frame) {
            Some(Frame::Snapshot(sample)) => *sample,
            _ => panic!("not a snapshot: {}", String::from_utf8_lossy(&frame)),
        }
    }
}

#[cfg(unix)]
#[test]
fn reads_a_macos_host_from_its_recorded_tool_output() {
    use recorded::*;

    let first = snapshot(Some("macos"), &macos());
    let initial = first.snapshot(None);
    assert_eq!(initial.cores, 8);
    // iostat's second line covers the last second, so the first sample has CPU use.
    assert_eq!(initial.cpu_percent, Some(77.0));
    assert_eq!(initial.load, [8.60, 11.14, 18.34]);
    assert_eq!(
        initial.memory,
        Usage {
            used: 19_616_940_032,
            total: 25_769_803_776
        }
    );
    assert_eq!(
        initial.swap,
        Usage {
            used: 23_222_687_744,
            total: 23_622_320_128
        }
    );
    let mounts: Vec<_> = initial
        .disks
        .iter()
        .map(|disk| disk.mount.as_str())
        .collect();
    assert_eq!(
        mounts,
        ["/", "/System/Volumes/Data", "/Volumes/Backup Disk"]
    );
    assert_eq!(
        initial.disks[1].usage,
        Usage {
            used: 1_384_032_012 * 1024,
            total: 1_948_455_240 * 1024
        }
    );
    let links: Vec<_> = initial
        .network
        .iter()
        .map(|link| link.name.as_str())
        .collect();
    assert_eq!(links, ["awdl0", "en0", "gif0", "utun0"]);
    assert_eq!(initial.uptime_seconds, 724_295.0);

    let later = replaced(
        replaced(
            replaced(macos(), "sysctl", "7794630519683", "7794632519683"),
            "netstat",
            "116254793936 62778694     0 31693317004",
            "116254795936 62778694     0 31693318004",
        ),
        "date",
        "1795961123",
        "1795961125",
    );
    let next = snapshot(Some("macos"), &later).snapshot(Some(&first));
    let en0 = next.network.iter().find(|link| link.name == "en0").unwrap();
    assert_eq!(en0.receive_rate, Some(1000.0));
    assert_eq!(en0.send_rate, Some(500.0));
    let utun0 = next
        .network
        .iter()
        .find(|link| link.name == "utun0")
        .unwrap();
    assert_eq!(utun0.receive_rate, Some(0.0));
}

#[cfg(unix)]
#[test]
fn reads_a_freebsd_host_from_its_recorded_tool_output() {
    use recorded::*;

    let first = snapshot(Some("freebsd"), &freebsd());
    let initial = first.snapshot(None);
    assert_eq!(initial.cores, 4);
    assert_eq!(initial.cpu_percent, None);
    assert_eq!(initial.load, [0.42, 0.30, 0.25]);
    assert_eq!(
        initial.memory,
        Usage {
            used: 2_209_882_112,
            total: 8_558_682_112
        }
    );
    assert_eq!(
        initial.swap,
        Usage {
            used: 67_108_864,
            total: 3_221_225_472
        }
    );
    let mounts: Vec<_> = initial
        .disks
        .iter()
        .map(|disk| disk.mount.as_str())
        .collect();
    assert_eq!(mounts, ["/", "/tmp", "/usr/home", "/zroot", "/var/log"]);
    assert_eq!(
        initial.disks[0].usage,
        Usage {
            used: 4_512_340 * 1024,
            total: 93_454_428 * 1024
        }
    );
    let links: Vec<_> = initial
        .network
        .iter()
        .map(|link| link.name.as_str())
        .collect();
    assert_eq!(links, ["vtnet0"]);
    assert_eq!(initial.uptime_seconds, 4000.0);

    // Two seconds of statistics clock ticks on four CPUs at 127 Hz, a quarter busy.
    let later = replaced(
        replaced(
            replaced(
                freebsd(),
                "sysctl",
                "kern.cp_time: 51200 120 30480 2210 1945990",
                "kern.cp_time: 51454 120 30480 2210 1946752",
            ),
            "netstat",
            "210338721    90210     0    9821023",
            "210340721    90210     0    9821523",
        ),
        "date",
        "1795904000",
        "1795904002",
    );
    let next = snapshot(Some("freebsd"), &later).snapshot(Some(&first));
    assert_eq!(next.cpu_percent, Some(25.0));
    assert_eq!(next.network[0].receive_rate, Some(1000.0));
    assert_eq!(next.network[0].send_rate, Some(250.0));
}

#[cfg(unix)]
#[test]
fn asks_uname_when_no_system_was_detected_and_reports_others_as_unsupported() {
    use recorded::*;

    let mut tools = macos();
    tools.push(("uname", "Darwin\n".into()));
    assert_eq!(snapshot(None, &tools).cores, 8);

    let mut tools = freebsd();
    tools.push(("uname", "FreeBSD\n".into()));
    assert_eq!(snapshot(None, &tools).cores, 4);

    for system in ["SunOS", "OpenBSD", ""] {
        let tools = [("uname", format!("{system}\n"))];
        assert_eq!(sample(None, &tools), b"unsupported\nend\n", "{system:?}");
    }
}

#[cfg(unix)]
#[test]
fn a_tool_that_fails_gives_no_snapshot() {
    use recorded::*;

    let tools: Vec<_> = macos()
        .into_iter()
        .filter(|(name, _)| *name != "vm_stat")
        .chain([("vm_stat", String::new())])
        .collect();
    let frame = sample(Some("macos"), &tools);
    assert!(
        parse_frame(&frame).is_none(),
        "{}",
        String::from_utf8_lossy(&frame)
    );
}

const WITH_PROCESSES: &str = "proc 1 12.50 9840 root /sbin/init splash
proc 4410 100.00 393216 deploy node /srv/app/server.js
proc 4502 3.00 400 deploy ./a b) --flag
";

fn with_processes(frame: &[u8], processes: &str) -> Vec<u8> {
    let frame = std::str::from_utf8(frame).unwrap();
    frame
        .replace("end\n", &format!("{processes}end\n"))
        .into_bytes()
}

#[test]
fn processes_use_cpu_time_between_two_samples() {
    let first = parsed(&with_processes(FIRST, WITH_PROCESSES));
    let initial = first.snapshot(None);
    let processes = initial.processes.as_ref().unwrap();
    assert_eq!(processes.len(), 3);
    assert_eq!(
        processes[1],
        ProcessUsage {
            pid: 4410,
            user: "deploy".into(),
            cpu_percent: None,
            memory: 393_216 * 1024,
            command: "node /srv/app/server.js".into(),
        }
    );
    assert_eq!(processes[2].command, "./a b) --flag");

    // Two seconds later: 4410 used 3 s on two cores, 1 used nothing, 4502
    // shows less time than before (a new process with the same id), 77 is new.
    let later = "proc 1 12.50 9840 root /sbin/init splash
proc 4410 103.00 393216 deploy node /srv/app/server.js
proc 4502 0.50 400 deploy ./other
proc 77 1.00 10 root \n";
    let next = parsed(&with_processes(SECOND, later)).snapshot(Some(&first));
    let cpu: Vec<_> = next
        .processes
        .unwrap()
        .iter()
        .map(|process| (process.pid, process.cpu_percent))
        .collect();
    assert_eq!(
        cpu,
        [
            (1, Some(0.0)),
            (77, None),
            (4410, Some(150.0)),
            (4502, None)
        ]
    );
    assert_eq!(parsed(SECOND).snapshot(Some(&first)).processes, None);
}

#[test]
fn process_lines_keep_odd_commands_but_reject_bad_fields() {
    let mut frame = with_processes(FIRST, "proc 9 1.00 10 root caf");
    // A command cut inside a character, and a stray control character.
    frame.splice(frame.len() - 4..frame.len() - 4, *b"\xc3\x01\n");
    let processes = parsed(&frame).snapshot(None).processes.unwrap();
    assert_eq!(processes[0].command, "caf\u{fffd}?");

    for bad in [
        "proc 0 1.00 10 root init\n",
        "proc -1 1.00 10 root init\n",
        "proc 9 NaN 10 root init\n",
        "proc 9 1.00 -10 root init\n",
        "proc 9 1.00 10\n",
        "proc 9 1.00 10 root x\nproc 9 1.00 10 root y\n",
    ] {
        assert!(
            parse_frame(&with_processes(FIRST, bad)).is_none(),
            "{bad:?}"
        );
    }
    let too_many: String = (1..=MAX_PROCESSES + 1)
        .map(|pid| format!("proc {pid} 0.00 1 root x\n"))
        .collect();
    assert!(parse_frame(&with_processes(FIRST, &too_many)).is_none());
}

#[test]
fn the_request_line_names_the_sections_asked_for() {
    assert_eq!(ResourceSections::default().request(), "\n");
    let sections: ResourceSections = serde_json::from_str(r#"["processes", "processes"]"#).unwrap();
    assert!(sections.contains(ResourceSection::Processes));
    assert_eq!(sections.request(), "processes\n");
    assert!(serde_json::from_str::<ResourceSections>(r#"["shell"]"#).is_err());
}

#[test]
fn a_signal_is_a_fixed_name_and_a_process_id() {
    assert_eq!(
        signal_command(4410, ProcessSignal::Term).unwrap(),
        "exec /bin/sh -c 'LC_ALL=C; export LC_ALL; kill -s TERM 4410'"
    );
    assert!(signal_command(9, ProcessSignal::Kill)
        .unwrap()
        .ends_with("kill -s KILL 9'"));
    assert!(signal_command(0, ProcessSignal::Term).is_none());
    assert!(signal_command(u32::MAX, ProcessSignal::Term).is_none());
    let signals: Vec<ProcessSignal> =
        serde_json::from_str(r#"["term", "int", "hup", "kill", "stop", "cont"]"#).unwrap();
    assert_eq!(signals.len(), 6);
}

#[test]
fn kill_failures_say_why() {
    assert!(signal_result(7, 0, b"").is_ok());
    for message in [
        &b"sh: 1: kill: Operation not permitted\n"[..],
        b"bash: line 1: kill: (1) - Operation not permitted\n",
    ] {
        assert!(matches!(
            signal_result(1, 1, message),
            Err(SignalError::PermissionDenied(1))
        ));
    }
    assert!(matches!(
        signal_result(7, 1, b"kill: 7: No such process\n"),
        Err(SignalError::NoSuchProcess(7))
    ));
    match signal_result(7, 2, b"kill: something else\n") {
        Err(SignalError::Failed(message)) => assert_eq!(message, "kill: something else"),
        other => panic!("{other:?}"),
    }
}

#[cfg(unix)]
#[test]
fn reads_linux_processes_from_proc_and_ps() {
    use recorded::*;

    let tools = vec![
        ("cat", include_str!("fixtures/linux/stat.txt").to_owned()),
        ("ps", include_str!("fixtures/linux/ps.txt").to_owned()),
        ("getconf", "100\n".to_owned()),
    ];
    let processes = processes("linux", &tools);
    let listed: Vec<_> = processes
        .iter()
        .map(|(pid, process)| {
            (
                *pid,
                process.cpu_seconds,
                process.memory_kib,
                process.user.as_str(),
                process.command.as_str(),
            )
        })
        .collect();
    // ps's own line has no /proc entry and is left out; so is 9999, which ps
    // did not list.
    assert_eq!(
        listed,
        [
            (1, 13.85, 9840, "root", "/sbin/init splash"),
            (2, 0.04, 0, "root", "[kthreadd]"),
            (
                612,
                0.55,
                8416,
                "root",
                "sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups"
            ),
            (
                2841,
                56.5,
                245_760,
                "postgres",
                "/usr/lib/postgresql/16/bin/postgres -D /var/lib/postgresql/16/main"
            ),
            (3307, 3.1, 5120, "deploy", "tmux new-session -s work"),
            (
                4410,
                1273.1,
                393_216,
                "deploy",
                "node /srv/app/server.js --port 8080 --name ünïcode"
            ),
            (4502, 0.02, 400, "deploy", "./a b) --flag"),
        ]
    );

    let fast = replaced(tools, "getconf", "100", "1000");
    assert_eq!(processes_of(&fast)[3], (2841, 5.65));
}

#[cfg(unix)]
fn processes_of(tools: &[(&str, String)]) -> Vec<(u32, f64)> {
    recorded::processes("linux", tools)
        .iter()
        .map(|(pid, process)| (*pid, process.cpu_seconds))
        .collect()
}

#[cfg(unix)]
#[test]
fn reads_macos_and_freebsd_processes_from_ps() {
    use recorded::*;

    let macos = processes(
        "macos",
        &[("ps", include_str!("fixtures/macos/ps.txt").to_owned())],
    );
    let times: Vec<_> = macos
        .iter()
        .map(|(pid, process)| (*pid, process.cpu_seconds))
        .collect();
    assert_eq!(
        times,
        [
            (1, 10_044.08),
            (555, 3_948.67),
            (558, 272.13),
            (7443, 88_339.75),
            (48461, 337_981.68),
            (51022, 0.04),
            (51990, 0.0),
        ]
    );
    let (_, server) = &macos[3];
    assert_eq!(server.user, "_windowserver");
    assert_eq!(server.memory_kib, 51_168);
    // Commands are cut to 256 bytes on the Host.
    assert_eq!(macos[4].1.command.len(), 256);
    assert_eq!(macos[2].1.command, "/usr/libexec/UserEventAgent (System)");

    // Hand-written in FreeBSD's ps format, including a time with days.
    let freebsd = processes(
        "freebsd",
        &[("ps", include_str!("fixtures/freebsd/ps.txt").to_owned())],
    );
    let listed: Vec<_> = freebsd
        .iter()
        .map(|(pid, process)| (*pid, process.cpu_seconds, process.user.as_str()))
        .collect();
    assert_eq!(
        listed,
        [
            (1, 0.04, "root"),
            (612, 1.37, "root"),
            (790, 0.12, "root"),
            (845, 93_784.5, "www"),
            (1204, 720.0, "postgres"),
            (1388, 0.02, "deploy"),
            (1390, 0.0, "deploy"),
        ]
    );
    assert_eq!(freebsd[3].1.command, "nginx: worker process (nginx)");
}

#[cfg(unix)]
#[test]
fn the_sampler_lists_processes_only_when_asked() {
    use recorded::*;

    let mut tools = macos();
    tools.push(("ps", include_str!("fixtures/macos/ps.txt").to_owned()));
    let frame = sample_with(SAMPLER, Some("macos"), &tools, b"processes\n");
    let Some(Frame::Snapshot(sample)) = parse_frame(&frame) else {
        panic!("{}", String::from_utf8_lossy(&frame));
    };
    assert_eq!(sample.snapshot(None).processes.unwrap().len(), 7);
    assert_eq!(
        snapshot(Some("macos"), &tools).snapshot(None).processes,
        None
    );

    // A ps that fails leaves the list out rather than the snapshot.
    let mut tools: Vec<_> = tools
        .into_iter()
        .filter(|(name, _)| *name != "ps")
        .collect();
    tools.push(("ps", String::new()));
    let frame = sample_with(SAMPLER, Some("macos"), &tools, b"processes\n");
    let Some(Frame::Snapshot(sample)) = parse_frame(&frame) else {
        panic!("{}", String::from_utf8_lossy(&frame));
    };
    assert_eq!(sample.snapshot(None).processes, None);
}

#[cfg(unix)]
fn report(frame_lines: &[u8]) -> Sample {
    let mut frame = FIRST.to_vec();
    frame.splice(
        frame.len() - 4..frame.len() - 4,
        frame_lines.iter().copied(),
    );
    parsed(&frame)
}

#[cfg(unix)]
fn containers_of(tools: &[(&str, String)], asked: bool) -> Option<ContainerReport> {
    let call = if asked {
        "report_containers sample"
    } else {
        "report_containers"
    };
    report(&recorded::section(call, tools))
        .snapshot(None)
        .containers
}

#[cfg(unix)]
#[test]
fn lists_docker_containers_from_recorded_output() {
    let tools = [("docker", include_str!("fixtures/docker/ps.txt").to_owned())];
    let Some(ContainerReport::Listed { containers }) = containers_of(&tools, true) else {
        panic!("not listed");
    };
    let listed: Vec<_> = containers
        .iter()
        .map(|c| (c.id.as_str(), c.name.as_str(), c.state, c.status.as_str()))
        .collect();
    assert_eq!(
        listed,
        [
            ("9f3c2a1b7d4e", "web", ContainerState::Running, "Up 3 hours"),
            (
                "41d0e8c6a2f9",
                "db",
                ContainerState::Running,
                "Up 3 hours (healthy)"
            ),
            (
                "c7b2e4f1a9d3",
                "worker",
                ContainerState::Paused,
                "Up 2 days (Paused)"
            ),
            (
                "0a8d6f2c3e1b",
                "migrate",
                ContainerState::Exited,
                "Exited (0) 5 minutes ago"
            ),
            (
                "e5b9c1d7f3a2",
                "cron",
                ContainerState::Restarting,
                "Restarting (1) 12 seconds ago"
            ),
            (
                "3b6a9e2d8c4f",
                "scratch",
                ContainerState::Created,
                "Created"
            ),
        ]
    );
    assert_eq!(containers[0].image, "nginx:1.27-alpine");
    assert_eq!(containers[0].ports, "0.0.0.0:8080->80/tcp, :::8080->80/tcp");
    assert_eq!(
        containers[2].image,
        "registry.example.com:5000/team/worker:2.4.1"
    );
    assert_eq!(containers[2].ports, "");
}

#[cfg(unix)]
#[test]
fn an_older_docker_without_state_is_asked_again_and_its_status_read() {
    use recorded::failing;

    let old = failing(
        include_str!("fixtures/docker/ps-old-error.txt"),
        Some((".State", include_str!("fixtures/docker/ps-old.txt"))),
    );
    let Some(ContainerReport::Listed { containers }) = containers_of(&[("docker", old)], true)
    else {
        panic!("not listed");
    };
    let states: Vec<_> = containers
        .iter()
        .map(|c| (c.name.as_str(), c.state))
        .collect();
    assert_eq!(
        states,
        [
            ("web", ContainerState::Running),
            ("migrate", ContainerState::Exited),
            ("worker", ContainerState::Paused),
            ("old", ContainerState::Dead),
        ]
    );
    assert_eq!(containers[1].image, "10.0.4.12:5000/migrate:1.0");
}

#[cfg(unix)]
#[test]
fn docker_that_refuses_or_is_absent_is_a_note_or_nothing() {
    use recorded::failing;

    let denied = failing(include_str!("fixtures/docker/ps-denied.txt"), None);
    assert_eq!(
        containers_of(&[("docker", denied)], true),
        Some(ContainerReport::Denied)
    );
    let stopped = failing(include_str!("fixtures/docker/ps-stopped.txt"), None);
    assert_eq!(
        containers_of(&[("docker", stopped.clone())], true),
        Some(ContainerReport::Unavailable)
    );
    // Not asked for: docker is not run, only found.
    assert_eq!(
        containers_of(&[("docker", stopped)], false),
        Some(ContainerReport::NotSampled)
    );
    assert_eq!(containers_of(&[], true), None);
    assert_eq!(containers_of(&[], false), None);
}

#[cfg(unix)]
fn gpus_of(tools: &[(&str, String)], asked: bool) -> Option<GpuReport> {
    let call = if asked {
        "report_gpus sample"
    } else {
        "report_gpus"
    };
    report(&recorded::section(call, tools)).snapshot(None).gpus
}

#[cfg(unix)]
#[test]
fn reads_nvidia_gpus_with_values_the_card_does_not_report_left_out() {
    let tools = [(
        "nvidia-smi",
        include_str!("fixtures/nvidia/query.txt").to_owned(),
    )];
    let Some(GpuReport::Listed { gpus }) = gpus_of(&tools, true) else {
        panic!("not listed");
    };
    assert_eq!(
        gpus[0],
        Gpu {
            index: 0,
            name: "NVIDIA A100-SXM4-80GB".into(),
            utilization_percent: Some(87.0),
            memory: Some(Usage {
                used: 61_440 * 1024 * 1024,
                total: 81_920 * 1024 * 1024
            }),
            temperature_celsius: Some(64.0),
        }
    );
    assert_eq!(gpus[1].utilization_percent, Some(0.0));
    assert_eq!(
        gpus[2],
        Gpu {
            index: 2,
            name: "NVIDIA GeForce GTX 1080".into(),
            utilization_percent: None,
            memory: Some(Usage {
                used: 1024 * 1024 * 1024,
                total: 8192 * 1024 * 1024
            }),
            temperature_celsius: None,
        }
    );
}

#[cfg(unix)]
#[test]
fn an_older_nvidia_smi_is_asked_for_the_basic_fields() {
    use recorded::failing;

    let old = failing(
        include_str!("fixtures/nvidia/query-old-error.txt"),
        Some((
            "temperature.gpu",
            include_str!("fixtures/nvidia/query-basic.txt"),
        )),
    );
    let Some(GpuReport::Listed { gpus }) = gpus_of(&[("nvidia-smi", old)], true) else {
        panic!("not listed");
    };
    assert_eq!(gpus.len(), 2);
    assert_eq!(gpus[0].name, "Tesla K80");
    assert_eq!(gpus[0].utilization_percent, None);
    assert_eq!(gpus[0].temperature_celsius, None);
    assert_eq!(gpus[0].memory.unwrap().used, 2047 * 1024 * 1024);
}

#[cfg(unix)]
#[test]
fn nvidia_smi_without_a_driver_or_absent_is_a_note_or_nothing() {
    use recorded::failing;

    let failed = failing(include_str!("fixtures/nvidia/query-failed.txt"), None);
    assert_eq!(
        gpus_of(&[("nvidia-smi", failed.clone())], true),
        Some(GpuReport::Unavailable)
    );
    assert_eq!(
        gpus_of(&[("nvidia-smi", failed)], false),
        Some(GpuReport::NotSampled)
    );
    assert_eq!(gpus_of(&[], true), None);
}

#[test]
fn container_and_gpu_lines_are_checked() {
    let ok = report_lines("containers listed\ncontainer a1\tweb\tnginx\t\tUp 1 second\t\n");
    assert!(ok.is_some());
    for bad in [
        // A container without its report line, or with a non-listing one.
        "container a1\tweb\tnginx\trunning\tUp\t\n",
        "containers denied\ncontainer a1\tweb\tnginx\trunning\tUp\t\n",
        // Too few fields, a bad id, two report lines, an unknown report.
        "containers listed\ncontainer a1\tweb\tnginx\trunning\n",
        "containers listed\ncontainer A-1\tweb\tnginx\trunning\tUp\t\n",
        "containers listed\ncontainers listed\n",
        "containers maybe\n",
        "gpu 0\tA100\t1\t1\t1\t1\n",
        "gpus listed\ngpu x\tA100\t1\t1\t1\t1\n",
        "gpus listed\ngpu 0\tA100\t1\t9\t1\t1\n",
    ] {
        assert!(report_lines(bad).is_none(), "{bad:?}");
    }
    let too_many: String = (0..=MAX_CONTAINERS)
        .map(|n| format!("container {n:x}\tc{n}\timage\trunning\tUp\t\n"))
        .collect();
    assert!(report_lines(&format!("containers listed\n{too_many}")).is_none());
}

fn report_lines(lines: &str) -> Option<Frame> {
    parse_frame(&with_processes(FIRST, lines))
}

#[test]
fn the_request_line_names_containers_and_gpus() {
    let sections: ResourceSections =
        serde_json::from_str(r#"["processes", "gpus", "containers"]"#).unwrap();
    assert_eq!(sections.request(), "containers gpus processes\n");
}

#[cfg(unix)]
#[test]
fn the_sampler_reports_containers_and_gpus_only_when_asked() {
    use recorded::*;

    let mut tools = macos();
    tools.push(("docker", include_str!("fixtures/docker/ps.txt").to_owned()));
    tools.push((
        "nvidia-smi",
        include_str!("fixtures/nvidia/query.txt").to_owned(),
    ));
    let frame = sample_with(SAMPLER, Some("macos"), &tools, b"containers gpus\n");
    let Some(Frame::Snapshot(sample)) = parse_frame(&frame) else {
        panic!("{}", String::from_utf8_lossy(&frame));
    };
    let snapshot = sample.snapshot(None);
    assert!(
        matches!(snapshot.containers, Some(ContainerReport::Listed { ref containers }) if containers.len() == 6)
    );
    assert!(matches!(snapshot.gpus, Some(GpuReport::Listed { ref gpus }) if gpus.len() == 3));

    let idle = snapshot_of(&tools);
    assert_eq!(idle.containers, Some(ContainerReport::NotSampled));
    assert_eq!(idle.gpus, Some(GpuReport::NotSampled));
}

#[cfg(unix)]
fn snapshot_of(tools: &[(&str, String)]) -> ResourceSnapshot {
    recorded::snapshot(Some("macos"), tools).snapshot(None)
}
