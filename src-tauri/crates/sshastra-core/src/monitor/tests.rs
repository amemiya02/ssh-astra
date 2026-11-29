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
        Frame::Snapshot(sample) => sample,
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
        let dir = tempfile::tempdir().unwrap();
        for (name, output) in tools {
            let recorded = dir.path().join(format!("{name}.out"));
            std::fs::write(&recorded, output).unwrap();
            let stub = dir.path().join(name);
            std::fs::write(
                &stub,
                format!(
                    "#!/bin/sh\n[ \"$LC_ALL\" = C ] || exit 3\ncat '{}'\n",
                    recorded.display()
                ),
            )
            .unwrap();
            std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let mut child = Command::new("/bin/sh")
            .arg("-c")
            .arg(SAMPLER)
            .arg("sshastra-resource-sampler")
            .args(system)
            .env("PATH", format!("{}:/usr/bin:/bin", dir.path().display()))
            .env("LC_ALL", "de_DE.UTF-8")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(b"\n").unwrap();
        child.wait_with_output().unwrap().stdout
    }

    pub fn snapshot(system: Option<&str>, tools: &[(&str, String)]) -> Sample {
        let frame = sample(system, tools);
        match parse_frame(&frame) {
            Some(Frame::Snapshot(sample)) => sample,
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
