//! Executable counterexamples & proofs for uncovered implicit assumptions (`sshastra-core`).
//!
//! Each test asserts the TRUE invariant that must hold. Broken assumptions fail
//! before fixing and pass once hardened; proven assumptions pass directly.

use std::collections::BTreeMap;

use serde_json::json;

use crate::agent::sensitive::is_sensitive;
use crate::files::is_sudoers;
use crate::ssh_config::{self, ParseContext};
use crate::sync::container::{ContainerError, Key, MAX_FILE_SIZE};
use crate::sync::portability::Portability;
use crate::terminal::in_terminal_transfer::trigger::{Detected, Detector};
use crate::terminal::{MarkerCheck, ShellOutput, TerminalCharset};

/// Assumption 1.6 (PROVEN HOLDS): `ssh_config` duration parser byte-slices `&part[..part.len() - 1]`
/// only when the final byte is ASCII (`s`/`m`/`h`/`d`/`w`), never panicking on multibyte UTF-8.
#[test]
fn a1_6_proof_ssh_config_duration_utf8_boundary() {
    for raw in [
        "Host t\n  ServerAliveInterval 10s\n",
        "Host t\n  ServerAliveInterval 10中文\n",
        "Host t\n  ServerAliveInterval 🦀s\n",
        "Host t\n  ServerAliveInterval 中m\n",
        "Host t\n  ServerAliveInterval \u{00e9}\n",
    ] {
        // Must never panic regardless of non-ASCII duration values
        let ctx = ParseContext {
            local_user: "alice".into(),
        };
        let _ = ssh_config::parse(raw, &ctx, &mut |_| Ok(Vec::new()));
    }
}

/// Assumption 2.2: Overflowing or CAN/SUB-aborted `6973;` OSC marker must NEVER leak the
/// secret `MarkerCheck` token into terminal output/logs, and `FISH_HOOK` must check byte length.
#[test]
fn a2_2_shell_output_never_leaks_marker_check_on_overflow_or_abort() {
    let check = MarkerCheck::random();
    let secret = check.as_str().to_owned();

    // 1. Overflow (> 8192 bytes) inside a `6973;start` marker carrying the secret check
    let mut so = ShellOutput::new(TerminalCharset::Utf8, 0);
    so.set_check(Some(check.clone()));
    let huge = format!("\x1b]6973;start;1;{};{}\x07", secret, "A".repeat(9000));
    let shown = so.feed(huge.as_bytes());
    let text = String::from_utf8_lossy(&shown.output);
    assert!(
        !text.contains(&secret),
        "overflowed 6973 marker leaked secret MarkerCheck to output!"
    );

    // 2. CAN (0x18) aborted `6973;start` marker carrying the secret check
    let mut so2 = ShellOutput::new(TerminalCharset::Utf8, 0);
    so2.set_check(Some(check.clone()));
    let aborted = format!("\x1b]6973;start;1;{};cmd\x18after", secret);
    let shown2 = so2.feed(aborted.as_bytes());
    let text2 = String::from_utf8_lossy(&shown2.output);
    assert!(
        !text2.contains(&secret),
        "aborted 6973 marker leaked secret MarkerCheck to output!"
    );

    // 3. `injection(&check)` fish hook must guard byte length (`string length -b` or `wc -c`),
    //    not Unicode code-point length (`string length --`), so 1,000 CJK chars (9,000 URL bytes)
    //    cannot overflow MAX_PAYLOAD (8192).
    let hook = crate::terminal::injection(&check);
    assert!(
        !hook.contains("test (string length -- \"$line\") -le 2700"),
        "FISH_HOOK still counts code points instead of bytes!"
    );
}

/// Assumption 2.5 (FIXED EARLIER — VERIFIED): TRZSZ detector must still detect a valid trigger
/// arriving after an overlong (>256B) marker on the same newline-free chunk.
#[test]
fn a2_5_trzsz_detector_finds_trigger_after_overlong_marker() {
    let mut det = Detector::default();
    let chunk1 = format!(
        "::TRZSZ:TRANSFER:{}::TRZSZ:TRANSFER:S:1.2.0:1764380000000:0",
        " ".repeat(300)
    );
    let _ = det.feed(chunk1.into_bytes());
    let res = det.feed(b"\r\n".to_vec());
    assert!(
        matches!(res, Detected::Trigger { .. }),
        "real TRZSZ trigger after overlong marker was missed: {res:?}"
    );
}

/// Assumption 3.6: macOS `/private/etc/*` canonical paths must be recognized by `is_sensitive`
/// just like `/etc/*`.
#[test]
fn a3_6_macos_private_etc_paths_are_sensitive() {
    for path in [
        "/private/etc/shadow",
        "/private/etc/master.passwd",
        "/private/etc/ssl/private/server.pem",
        "/private/etc/letsencrypt/live/a/cert.pem",
        "/PRIVATE/ETC/master.passwd",
        "/tmp/../etc/shadow",
        "/home/u/.config/x/../gcloud/credentials",
    ] {
        assert!(is_sensitive(path), "path {path} bypassed is_sensitive!");
    }
}

/// Assumption 3.7: macOS `/private/etc/sudoers` & `/private/etc/sudoers.d/*` must be recognized
/// by `is_sudoers` so `save_as_root` runs `visudo` and atomic replace on macOS SSH hosts.
#[test]
fn a3_7_macos_private_etc_sudoers_is_recognized() {
    for path in [
        "/private/etc/sudoers",
        "/private/etc/sudoers.d/admins",
        "/private/etc/sudoers.d/90-local",
    ] {
        assert!(
            is_sudoers(path),
            "macOS canonical sudoers path {path} bypassed is_sudoers!"
        );
    }
    assert!(!is_sudoers("/private/etc/sudoers.d/sub/file"));
    assert!(!is_sudoers("/private/etc/hosts"));
}

/// Assumption 5.4: Sync `sections_to_write` must NEVER let incoming remote sync items overwrite
/// `local_fields`, and `Key::seal` must refuse payloads whose sealed file exceeds `MAX_FILE_SIZE`.
#[test]
fn a5_4_sync_portability_blocks_local_field_overwrite_and_key_seal_enforces_max_size() {
    let sections = json!({
        "terminal": { "fontSize": 14, "localShell": "/bin/zsh" }
    });
    let incoming: BTreeMap<String, serde_json::Value> = [
        ("terminal.fontSize".into(), json!(16)),
        // Malicious or stale remote sync item targeting a local-only field:
        ("terminal.localShell".into(), json!("/bin/evil")),
    ]
    .into();
    let written =
        Portability::table().sections_to_write(sections.as_object().unwrap(), &incoming, &[]);
    let term = written
        .iter()
        .find(|(name, _)| name == "terminal")
        .map(|(_, v)| v)
        .expect("terminal section should be updated");
    assert_eq!(
        term.get("localShell"),
        Some(&json!("/bin/zsh")),
        "incoming remote sync item overwrote local-only field terminal.localShell!"
    );

    // Whole-section replacement for an object section with local_fields must also preserve local_fields.
    let incoming_whole: BTreeMap<String, serde_json::Value> = [(
        "terminal".into(),
        json!({ "fontSize": 18, "localShell": "/bin/evil" }),
    )]
    .into();
    let written_whole =
        Portability::table().sections_to_write(sections.as_object().unwrap(), &incoming_whole, &[]);
    if let Some((_, term_whole)) = written_whole.iter().find(|(name, _)| name == "terminal") {
        assert_eq!(
            term_whole.get("localShell"),
            Some(&json!("/bin/zsh")),
            "whole-section remote sync item overwrote local-only field terminal.localShell!"
        );
    }

    // Key::seal must reject payloads whose sealed output would exceed MAX_FILE_SIZE (16 MiB)
    let key = Key::derive("test-pass", [7u8; 16]);
    let oversized = vec![0u8; MAX_FILE_SIZE - 32]; // + header + GCM tag > MAX_FILE_SIZE
    let sealed = key.seal(&oversized);
    assert!(
        matches!(sealed, Err(ContainerError::TooLarge)),
        "Key::seal created an unopenable > MAX_FILE_SIZE file instead of returning TooLarge!"
    );
}
