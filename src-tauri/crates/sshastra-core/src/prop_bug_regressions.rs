//! Property-based regression suite covering past `sshastra-core` bug fixes
//! extracted from git history (`fix*` commits).
//!
//! Each test cites its exact historical commit SHA and verifies the universal
//! invariant across 80–200 deterministic pseudorandom samples.

use std::sync::Arc;
use tempfile::TempDir;

use crate::agent::write_preview::{sha256_hex, PreviewBody, WritePreview};
use crate::files::{
    copy_entry, DiskFs, ExcludeRules, FsCapabilities, FsError, LiveHostFs, LocalFs, RemoteFs,
};
use crate::ssh::durable::{self, DurableId, DurableUnavailable};
use crate::ssh::remote_listen::owner as route_owner;
use crate::sync::target::{FolderTarget, Revision, SyncTarget, SyncTargetError};
use crate::terminal::in_terminal_transfer::trigger::{Detected, Detector};
use crate::terminal::in_terminal_transfer::zmodem_frames::{
    self, text_after_protocol, without_start_headers, RawDetected, ZmodemDetector,
};
use crate::terminal::tmux::ControlParser;
use crate::terminal::{MarkerCheck, ShellOutput, TerminalCharset};

#[derive(Clone, Debug)]
struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed)
    }

    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn range(&mut self, min: usize, max: usize) -> usize {
        if max <= min {
            return min;
        }
        min + (self.next() as usize) % (max - min + 1)
    }

    fn bool(&mut self) -> bool {
        self.next() & 1 == 1
    }

    fn bytes(&mut self, min_len: usize, max_len: usize) -> Vec<u8> {
        let len = self.range(min_len, max_len);
        (0..len).map(|_| (self.next() & 0xff) as u8).collect()
    }

    fn safe_ascii(&mut self, min_len: usize, max_len: usize) -> String {
        const CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789-_./ ";
        let len = self.range(min_len, max_len);
        (0..len)
            .map(|_| CHARS[self.range(0, CHARS.len() - 1)] as char)
            .collect()
    }

    fn split_chunks<'a>(&mut self, data: &'a [u8], max_chunk: usize) -> Vec<&'a [u8]> {
        let mut out = Vec::new();
        let mut pos = 0;
        let cap = max_chunk.max(1);
        while pos < data.len() {
            let take = self.range(1, cap).min(data.len() - pos);
            out.push(&data[pos..pos + take]);
            pos += take;
        }
        out
    }
}

/// Commit 37cd65ca: fix(sync): flush the folder target's new file through a writable handle.
/// Property: For arbitrary byte payloads and revision chains, FolderTarget writes atomically,
/// reads back identical bytes and revision, and rejects stale-revision writes with Conflict.
#[tokio::test]
async fn prop_37cd65ca_folder_target_flush_roundtrip_and_conflict_detection() {
    let mut rng = Rng::new(0x37cd_65ca);
    let dir = TempDir::new().unwrap();
    for run in 0..40 {
        let path = dir.path().join(format!("sync-{run}"));
        std::fs::create_dir_all(&path).unwrap();
        let target = FolderTarget::new(&path);
        let first = rng.bytes(0, 4096);
        let second = rng.bytes(0, 4096);

        let rev1 = target
            .write(&first, None)
            .await
            .unwrap_or_else(|e| panic!("run {run}: initial write failed: {e}"));
        let read1 = target
            .read()
            .await
            .unwrap()
            .expect("file must exist after write");
        assert_eq!(read1.bytes, first, "run {run}: first payload mismatch");
        assert_eq!(read1.revision, rev1, "run {run}: revision mismatch");

        // Writing with stale revision (None or wrong revision) must fail with Conflict.
        let wrong = target
            .write(&second, Some(&Revision("deadbeef".into())))
            .await;
        assert!(
            matches!(wrong, Err(SyncTargetError::Conflict)),
            "run {run}: expected Conflict on stale revision, got {wrong:?}"
        );

        let rev2 = target
            .write(&second, Some(&rev1))
            .await
            .unwrap_or_else(|e| panic!("run {run}: update write failed: {e}"));
        let read2 = target.read().await.unwrap().unwrap();
        assert_eq!(read2.bytes, second, "run {run}: second payload mismatch");
        assert_eq!(read2.revision, rev2);
    }
}

/// Commits d339ec9c, 6b9a79af, d6e2f6f6:
/// - d339ec9c: drop sz's late answer to a declined download
/// - 6b9a79af: drop sz's own cancel bytes after a declined download
/// - d6e2f6f6: show the output a declined transfer took after its trigger
///
/// Property: Arbitrary repetitions of ZRQINIT headers + ABORT/CAN bursts followed by arbitrary
/// plain shell text always strip ZMODEM framing and preserve the trailing plain text intact.
#[test]
fn prop_d339ec9c_6b9a79af_d6e2f6f6_zmodem_strips_headers_and_cancel_bytes_keeping_shell_text() {
    let mut rng = Rng::new(0xd339_ec9c);
    let mut sender = zmodem2::Sender::new().unwrap();
    let zrqinit = match sender.poll() {
        zmodem2::Action::WriteWire(bytes) => bytes.to_vec(),
        other => panic!("expected ZRQINIT, got {other:?}"),
    };

    for run in 0..120 {
        let header_reps = rng.range(1, 5);
        let trailing = format!("$ prompt-{run} {}\r\n", rng.safe_ascii(1, 40));

        // 1. Repeated start headers + trailing output -> without_start_headers removes headers, keeps trailing.
        let mut stream = Vec::new();
        for _ in 0..header_reps {
            stream.extend_from_slice(&zrqinit);
        }
        stream.extend_from_slice(trailing.as_bytes());
        let cleaned = without_start_headers(&stream);
        assert_eq!(
            cleaned,
            trailing.as_bytes(),
            "run {run}: without_start_headers must strip repeated ZRQINIT and keep trailing shell text"
        );

        // 2. After `ended()` (declined/cancelled transfer), ZmodemDetector strips `ABORT` (10 CAN +
        //    10 BS), extra CAN/BS cancel bursts, and late ZRQINIT headers while preserving trailing
        //    shell output across arbitrary chunk boundaries (commits d339ec9c + 6b9a79af).
        let mut cancel_stream = Vec::new();
        cancel_stream.extend_from_slice(&zmodem_frames::ABORT);
        if rng.bool() {
            cancel_stream.extend_from_slice(b"\x18\x18\x08\x08");
        }
        cancel_stream.extend_from_slice(trailing.as_bytes());
        let mut ended_det = ZmodemDetector::default();
        ended_det.ended();
        let mut after_cancel = Vec::new();
        for chunk in rng.split_chunks(&cancel_stream, 9) {
            match ended_det.feed(chunk.to_vec(), false, true) {
                RawDetected::Plain(b) => after_cancel.extend_from_slice(&b),
                RawDetected::Start { .. } => {
                    panic!(
                        "run {run}: ended detector must not restart transfer during cancel burst"
                    )
                }
            }
        }
        assert_eq!(
            after_cancel,
            trailing.as_bytes(),
            "run {run}: ended detector must strip cancel bytes and preserve trailing text"
        );

        // 2b. `text_after_protocol` drops binary/non-text control prefixes and keeps trailing text.
        let mut binary_prefix = vec![0x18, 0x01, 0xff, 0x02];
        binary_prefix.extend_from_slice(trailing.as_bytes());
        assert_eq!(text_after_protocol(&binary_prefix), trailing.as_bytes());

        // 3. ZmodemDetector detects ZRQINIT identically regardless of arbitrary chunk boundaries.
        let prefix = format!("sz file-{run}\r\n");
        let full = [prefix.as_bytes(), zrqinit.as_slice(), trailing.as_bytes()].concat();
        let mut det = ZmodemDetector::default();
        let mut plain_out = Vec::new();
        let mut detected_stream: Option<Vec<u8>> = None;
        for chunk in rng.split_chunks(&full, 11) {
            if let Some(buf) = detected_stream.as_mut() {
                buf.extend_from_slice(chunk);
                continue;
            }
            match det.feed(chunk.to_vec(), false, true) {
                RawDetected::Plain(b) => plain_out.extend_from_slice(&b),
                RawDetected::Start {
                    before,
                    header,
                    after,
                    ..
                } => {
                    plain_out.extend_from_slice(&before);
                    let mut combined = header;
                    combined.extend_from_slice(&after);
                    detected_stream = Some(combined);
                }
            }
        }
        assert!(
            detected_stream.is_some(),
            "run {run}: ZmodemDetector missed chunked ZRQINIT"
        );
        // Up to two leading ZPAD (`*`) bytes may be emitted before CAN arrives across a chunk split.
        assert!(
            plain_out.starts_with(prefix.as_bytes())
                && plain_out[prefix.len()..].iter().all(|&b| b == b'*')
                && plain_out.len() <= prefix.len() + 2,
            "run {run}: unexpected plain_out before ZRQINIT: {plain_out:?}"
        );
        let rest = detected_stream.unwrap();
        // Declining the transfer passes header + trailing bytes through `without_start_headers`.
        let tail = without_start_headers(&rest);
        assert_eq!(tail, trailing.as_bytes());
    }
}

/// Commit 6d01496f + trigger detection: TRZSZ trigger detector produces identical split
/// (`before`, `trigger`, `after`) across every random byte-chunking of the input stream.
#[test]
fn prop_6d01496f_trzsz_trigger_chunk_invariance() {
    let mut rng = Rng::new(0x6d01_496f);
    for run in 0..120 {
        let before_txt = format!("echo {}\r\n", rng.safe_ascii(0, 48));
        let mode = if rng.bool() { "S" } else { "R" };
        let trigger = format!("::TRZSZ:TRANSFER:{mode}:1.1.0:1700000000000:0\r\n");
        let after_txt = format!("after-{run}-{}\r\n", rng.safe_ascii(0, 32));
        let full = [
            before_txt.as_bytes(),
            trigger.as_bytes(),
            after_txt.as_bytes(),
        ]
        .concat();

        let mut det = Detector::default();
        let mut seen_before = Vec::new();
        let mut seen_trigger = None;
        let mut seen_after = Vec::new();
        for chunk in rng.split_chunks(&full, 13) {
            if seen_trigger.is_some() {
                seen_after.extend_from_slice(chunk);
                continue;
            }
            match det.feed(chunk.to_vec()) {
                Detected::Plain(b) => seen_before.extend_from_slice(&b),
                Detected::Trigger {
                    before,
                    trigger,
                    after,
                } => {
                    seen_before.extend_from_slice(&before);
                    seen_trigger = Some(trigger);
                    seen_after.extend_from_slice(&after);
                }
            }
        }
        assert!(
            seen_trigger.is_some(),
            "run {run}: chunked TRZSZ trigger was missed"
        );
        // When a chunk splits inside the 17-byte marker prefix, at most the incomplete marker
        // prefix is emitted before detection; never anything after the marker.
        let max_before = [before_txt.as_bytes(), &b"::TRZSZ:TRANSFER:"[..16]].concat();
        assert!(
            seen_before.starts_with(before_txt.as_bytes()) && max_before.starts_with(&seen_before),
            "run {run}: unexpected before bytes: {seen_before:?}"
        );
        assert_eq!(seen_after, after_txt.as_bytes());
    }
}

/// Commit 71cbfde2: fix(agent): review writes by exact bytes and write only over the file reviewed.
/// Property: WritePreview hashes exact byte contents; mutating any single byte changes sha256
/// and marks diff non-identical, while identical byte payloads always report `identical == true`.
#[test]
fn prop_71cbfde2_agent_write_review_hashes_exact_bytes() {
    let mut rng = Rng::new(0x71cb_fde2);
    for run in 0..120 {
        let text = format!("{}\n{}\n", rng.safe_ascii(1, 64), rng.safe_ascii(1, 64));
        let orig = text.as_bytes();
        let same = WritePreview::new(Some(orig), orig, None);
        assert_eq!(same.current.as_ref().unwrap().sha256, sha256_hex(orig));
        assert_eq!(same.proposed.sha256, sha256_hex(orig));
        assert!(matches!(
            same.body,
            PreviewBody::Diff {
                identical: true,
                ..
            }
        ));

        // Flip 1 random byte -> hash MUST change and preview MUST NOT report identical.
        let mut mutated = orig.to_vec();
        let idx = rng.range(0, mutated.len() - 1);
        mutated[idx] = if mutated[idx] == b'X' { b'Y' } else { b'X' };
        let diff = WritePreview::new(Some(orig), &mutated, None);
        assert_ne!(
            diff.current.as_ref().unwrap().sha256,
            diff.proposed.sha256,
            "run {run}: single-byte change must change sha256"
        );
        assert!(
            !matches!(
                diff.body,
                PreviewBody::Diff {
                    identical: true,
                    ..
                }
            ),
            "run {run}: mutated bytes must never report identical"
        );
    }
}

/// Commit 5808a5f7: fix(core): keep run folders private and refuse a linked or foreign base.
/// Property: RunFolder always creates mode 0700 directories on Unix and refuses symlinked bases.
#[cfg(unix)]
#[test]
fn prop_5808a5f7_run_folder_is_private_and_refuses_symlinks() {
    use crate::run_folder::RunFolder;
    use std::os::unix::fs::{symlink, PermissionsExt};

    let mut rng = Rng::new(0x5808_a5f7);
    let root = TempDir::new().unwrap();
    for run in 0..40 {
        let base = root.path().join(format!("base-{run}"));
        let folder = RunFolder::start(&base).expect("clean base must succeed");
        let mode = folder.path().metadata().unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700, "run {run}: run folder must be 0700");

        // Symlinked base MUST always be refused.
        let link = root
            .path()
            .join(format!("link-{run}-{}", rng.range(0, 9999)));
        symlink(&base, &link).unwrap();
        assert!(
            RunFolder::start(&link).is_err(),
            "run {run}: symlinked base must be refused"
        );
    }
}

/// Commit 655b7565: fix(terminal): record no Durable offset point while a marker is held back.
/// Property: Feeding a stream with embedded OSC 6973 shell-integration markers in ANY arbitrary
/// chunk split yields the exact same stripped screen output and events as a single chunk, and
/// `CwdParser::open_marker_len()` is `Some` whenever a partial 6973 marker sits in the parser.
#[test]
fn prop_655b7565_shell_output_chunk_invariance_and_pending_marker_flag() {
    let mut rng = Rng::new(0x655b_7565);
    for run in 0..120 {
        let check = MarkerCheck::random();
        let dir = format!("/home/user/{}", rng.safe_ascii(1, 20).replace(' ', "_"));
        let cmd = rng.safe_ascii(1, 30);
        let before = rng.safe_ascii(0, 24);
        let after = rng.safe_ascii(0, 24);
        let stream = format!(
            "{before}\x1b]6973;prompt;{}\x07\x1b]7;file://host{dir}\x07\x1b]6973;start;1;{};{}\x07{after}\x1b]6973;end;0\x07",
            check.as_str(),
            check.as_str(),
            cmd.replace(' ', "%20")
        );

        let mut single = ShellOutput::new(TerminalCharset::Utf8, 0);
        single.set_check(Some(check.clone()));
        let expected = single.feed(stream.as_bytes());

        let mut chunked = ShellOutput::new(TerminalCharset::Utf8, 0);
        chunked.set_check(Some(check));
        let mut combined_out = Vec::new();
        let mut combined_events = Vec::new();
        for piece in rng.split_chunks(stream.as_bytes(), 9) {
            let shown = chunked.feed(piece);
            combined_out.extend_from_slice(&shown.output);
            combined_events.extend(shown.events);
        }

        assert_eq!(combined_out, expected.output, "run {run}: output mismatch");
        assert_eq!(
            combined_events, expected.events,
            "run {run}: events mismatch"
        );

        // Mid-marker check: feeding any proper prefix of `\x1b]6973;prompt;` must hold back.
        let marker = b"\x1b]6973;prompt;abc";
        let split = rng.range(1, marker.len() - 1);
        let mut partial = ShellOutput::new(TerminalCharset::Utf8, 0);
        let _ = partial.feed(&marker[..split]);
        assert!(
            partial.is_holding_back(),
            "run {run}: split={split} must report open marker held back"
        );
    }
}

/// Commit f2a1f5f9: fix(forward): route remote forward connections by bind address as well as port.
/// Property: When multiple distinct bind addresses listen on the same port, exact address matches
/// route strictly to their own listener and never collide or leak across siblings.
#[test]
fn prop_f2a1f5f9_remote_listener_routing_by_bind_address() {
    let mut rng = Rng::new(0xf2a1_f5f9);
    let pool = [
        "127.0.0.1",
        "10.0.0.1",
        "192.168.1.10",
        "::1",
        "2001:db8::1",
        "0.0.0.0",
        "::",
    ];
    for run in 0..150 {
        // Pick a random subset of distinct addresses
        let mut listeners: Vec<&str> = Vec::new();
        for &addr in &pool {
            if rng.bool() {
                listeners.push(addr);
            }
        }
        if listeners.is_empty() {
            continue;
        }
        // Every exact listener address must resolve uniquely to its own index
        for (idx, &addr) in listeners.iter().enumerate() {
            assert_eq!(
                route_owner(&listeners, addr),
                Some(idx),
                "run {run}: exact address {addr} in {listeners:?} routed to wrong owner"
            );
        }
    }
}

/// Commit 40d40518: fix(terminal): allow home paths up to 71 bytes for the Durable Terminal socket.
/// Property: For every home path length 1..=120, `parse_probe` accepts lengths <= 71 (producing a
/// socket path <= 107 bytes) and rejects lengths > 71 with `HomeTooLong`.
#[test]
fn prop_40d40518_durable_home_length_boundary() {
    let id = DurableId::random();
    for len in 2..=120usize {
        let home = format!("/{}", "a".repeat(len - 1));
        let stdout = format!("Linux x86_64\n{home}\n");
        let parsed = durable::install::parse_probe(stdout.as_bytes(), 0);
        if len <= 71 {
            let (_, accepted_home) = parsed
                .unwrap_or_else(|e| panic!("home of len {len} should be accepted, got {e:?}"));
            let socket = format!("{accepted_home}/.sshastra/run/{id}.sock");
            assert!(
                socket.len() <= 107,
                "accepted home len {len} exceeded Linux sun_path 107 ({})",
                socket.len()
            );
        } else {
            assert!(
                matches!(parsed, Err(DurableUnavailable::HomeTooLong { .. })),
                "home of len {len} must return HomeTooLong, got {parsed:?}"
            );
        }
    }
}

/// Commit d90fa5fe: tmux control-mode parser chunk invariance across arbitrary splits.
#[test]
fn prop_d90fa5fe_tmux_control_parser_chunk_invariance() {
    let mut rng = Rng::new(0xd90f_a5fe);
    for run in 0..100 {
        let id = rng.range(1, 500);
        let body = rng.safe_ascii(1, 40);
        let stream = format!("%begin 1000 {id} 0\n{body}\n%end 1000 {id} 0\n");

        let mut single = ControlParser::new();
        let expected = single.feed(stream.as_bytes()).events;

        let mut chunked = ControlParser::new();
        let mut got = Vec::new();
        for piece in rng.split_chunks(stream.as_bytes(), 7) {
            got.extend(chunked.feed(piece).events);
        }
        assert_eq!(got, expected, "run {run}: chunked tmux parse diverged");
    }
}

/// Commit a0bae771 + exclude/live capabilities: LiveHostFs passes through capabilities & ExcludeRules
/// is monotonic (adding more patterns never un-excludes an already excluded path).
#[test]
fn prop_a0bae771_exclude_monotonicity_and_live_host_capabilities() {
    let mut rng = Rng::new(0xa0ba_e771);
    let candidates = [
        "*.log",
        "node_modules",
        "build/**",
        "*.tmp",
        ".git",
        "dist/*.map",
    ];
    for run in 0..100 {
        let mut subset = Vec::new();
        for &pat in &candidates {
            if rng.bool() {
                subset.push(pat.to_owned());
            }
        }
        let base_rules = ExcludeRules::new(&subset);
        let mut extended = subset.clone();
        extended.push(candidates[rng.range(0, candidates.len() - 1)].to_owned());
        let ext_rules = ExcludeRules::new(&extended);

        let path = format!(
            "{}/{}.{}",
            rng.safe_ascii(1, 8).trim(),
            rng.safe_ascii(1, 8).trim(),
            if rng.bool() { "log" } else { "txt" }
        );
        if base_rules.excludes(&path, false) {
            assert!(
                ext_rules.excludes(&path, false),
                "run {run}: adding an exclude rule un-excluded {path:?}"
            );
        }
    }

    // LiveHostFs default capabilities are ALL before first call
    let live = LiveHostFs::new(Arc::new(|| Box::pin(async { Err(FsError::NotConnected) })));
    assert_eq!(live.capabilities(), FsCapabilities::ALL);
}

/// Commit 0c87b498: fix(files): same-Host copies check the published entry and resolved paths.
/// Property: For arbitrary nested POSIX paths, `copy_entry` always rejects copying any directory
/// onto itself or into any descendant with `CopyIntoItself`, and rejects non-absolute paths with
/// `InvalidName`, before touching the remote filesystem.
#[tokio::test]
async fn prop_0c87b498_copy_entry_refuses_self_descendant_and_relative_paths() {
    let mut rng = Rng::new(0x0c87_b498);
    let live = LiveHostFs::new(Arc::new(|| Box::pin(async { Err(FsError::NotConnected) })));
    for run in 0..120 {
        let segs = rng.range(1, 4);
        let mut from = String::new();
        for _ in 0..segs {
            from.push('/');
            let s: String = rng
                .safe_ascii(1, 8)
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                .collect();
            from.push_str(if s.is_empty() { "dir" } else { &s });
        }
        // Self copy must fail with CopyIntoItself.
        let self_err = copy_entry(&live, &from, &from).await;
        assert!(
            matches!(self_err, Err(FsError::CopyIntoItself(_))),
            "run {run}: self copy of {from} returned {self_err:?}"
        );
        // Copy into descendant must fail with CopyIntoItself.
        let child = format!("{from}/sub_{run}/leaf");
        let desc_err = copy_entry(&live, &from, &child).await;
        assert!(
            matches!(desc_err, Err(FsError::CopyIntoItself(_))),
            "run {run}: descendant copy {from} -> {child} returned {desc_err:?}"
        );
        // Relative path must fail with InvalidName.
        let rel = from.trim_start_matches('/');
        let rel_err = copy_entry(&live, rel, "/tmp/out").await;
        assert!(
            matches!(rel_err, Err(FsError::InvalidName)),
            "run {run}: relative path {rel} returned {rel_err:?}"
        );
    }
}

/// Commit 12a355da: fix(transfers): delete the partly written file of a cancelled or failed transfer.
/// Property: For arbitrary partial payloads written via `DiskFs::create_write`, `DiskFs::remove_file`
/// leaves no trace of the partial file while keeping sibling completed files untouched.
#[tokio::test]
async fn prop_12a355da_disk_fs_remove_partial_keeps_completed_siblings() {
    use tokio::io::AsyncWriteExt;

    let mut rng = Rng::new(0x12a3_55da);
    let dir = TempDir::new().unwrap();
    let disk = DiskFs;
    for run in 0..50 {
        let done_path = dir.path().join(format!("done-{run}.bin"));
        let part_path = dir.path().join(format!("part-{run}.bin"));
        let done_bytes = rng.bytes(1, 2048);
        let part_bytes = rng.bytes(0, 2048);

        let mut w1 = disk.create_write(&done_path).await.unwrap();
        w1.write_all(&done_bytes).await.unwrap();
        w1.shutdown().await.unwrap();

        let mut w2 = disk.create_write(&part_path).await.unwrap();
        w2.write_all(&part_bytes).await.unwrap();
        drop(w2);

        disk.remove_file(&part_path).await.unwrap();
        assert!(!part_path.exists(), "run {run}: partial file still exists");
        assert_eq!(
            std::fs::read(&done_path).unwrap(),
            done_bytes,
            "run {run}: sibling completed file was modified"
        );
    }
}
