# `rz` / `sz` run on the `zmodem2` crate, on raw shell output

Status: accepted. Research ticket 276; ticket 277 implements it.

`rz` and `sz` (lrzsz on the Host) speak ZMODEM. Ticket 277 makes them a second protocol of In-terminal transfer, next to `trz` / `tsz`, through the `zmodem2` crate. The crate is a caller-driven state machine with no I/O of its own, so it fits the `TransferFilter` stage the way `trzsz::Session` does. The rest stays as it is: the `LocalEnd` trait, the accept question, Ctrl-C, progress text, staging and free names, and the Broadcast rules. ZMODEM is binary, so the stage must take the shell's raw bytes, not the decoded screen output. It does not work inside tmux, and it needs one extra escape for uploads through a nested `ssh`.

## Considered options

- **`zmodem2` 0.7.3** (crates.io, `MIT OR Apache-2.0`, <https://codeberg.org/jarkko/zmodem2>). Chosen. It has 26 releases since 2024-05; the last, 0.7.3, is from 2026-10-10. It is `no_std` and allocates nothing: fixed 1 KiB subpackets, 256-byte file names, 32-bit offsets. Its dependencies are `bitflags` 2, `hex` 0.4 and `thiserror` 1, which are all in `Cargo.lock` already. It needs edition 2024 (Rust 1.85). The API is `Sender` / `Receiver` with `poll()` returning `WriteWire`, `ReadFile`, `WriteFile`, `Event` or `Idle`, plus `submit_wire`, `timeout` and `abort`. Its integration tests run against lrzsz's `rz` / `sz` in both directions, including abort, modification times and modes. The receiver ignores `ZCOMMAND`, so `sz -c` never runs anything here. It has one maintainer and few users (about 25k downloads), so ticket 277's Docker tests are the safety net.
- **`rzsz` 0.1.5** (Apache-2.0). Rejected. It is a command-line replacement for lrzsz with blocking reads on a Unix file descriptor (`Read + AsFd`, `nix`). It cannot be driven by async byte chunks, it does not build on Windows, and it describes itself as a rewrite of GPL code.
- **`lrzsz2`**. Rejected: GPL-3.0-or-later.
- **Our own ZMODEM.** Rejected for now. It would need hex, binary-16 and binary-32 headers, ZDLE escaping, CRC-16 and CRC-32, `ZRQINIT`/`ZRINIT`/`ZSINIT`/`ZFILE`/`ZRPOS`/`ZDATA`/`ZEOF`/`ZFIN`/`ZSKIP`/`ZABORT`, the four subpacket ends, and `ZRPOS` recovery after a CRC error. That is about 1,500 to 2,000 lines plus interoperability debugging, or roughly two weeks, against three or four days with the crate. If the crate is abandoned, vendoring it is the fallback (see below).

## Design for ticket 277

### Detection

- Download: `sz` prints `rz\r`, then a `ZRQINIT` hex header, `**` `0x18` `B00` followed by 12 hex digits, then CR, `0x8a` and XON. Upload: `rz` prints `rz waiting to receive.`, then a `ZRINIT` hex header (`**` `0x18` `B01`...). A trigger is a whole hex header of type `00` or `01` whose CRC-16 checks. Text almost never contains the CAN byte (`0x18`), and the CRC rules out stray matches. The `rz\r` just before a `ZRQINIT` is dropped from the screen.
- Look for headers in the raw shell bytes, before `OutputDecoder`. A non-UTF-8 charset (GBK, Latin-1) rewrites bytes above 0x7f, which would break every data subpacket. Look before the tmux view stage too. While ZMODEM runs, the Runner hands raw bytes straight to the transfer and skips the decoder, the tmux stage and Shell integration events: file data may contain `ESC P1000p` or OSC 7. Output before the header goes the usual way.
- Never start in tmux view, and never on replayed output (the existing rules).
- A transfer that ends before it answered the program (declined, refused, no folder, Broadcast) gives its output back through `Step::Finish { output }`, as the `trzsz` path does. For ZMODEM, drop the repeated `ZRQINIT` / `ZRINIT` headers from that output first, or the detector starts the same transfer again.

### Sessions

- `zmodem.rs` beside `trzsz.rs`, with the same `Input` / `Action` channels, `Backlog`, `LocalEnd` and `TransferText`. `sz` is a download: ask `accept_download` first, then the folder, and only then create `Receiver::with_flow_control(0, true)`, because a new receiver queues its `ZRINIT` at once. Use manual file accept so each `FileStarted` gets a free name before `accept_file_at(0)`. Stage files and publish them as the `trzsz` path does. Each file is checked against the size in `ZFILE`, since ZMODEM has no whole-file checksum; every subpacket carries a CRC. `rz` is an upload of files only: picked files, or dropped files that are not folders. Folders and files of 4 GiB or more are turned down with a message.
- Name clashes. A download never replaces a local file: a taken name becomes `name (1).ext`, whatever management flag the Host sends (`sz -y` asks to overwrite). On an upload, the Host's `rz` decides: it skips by default, and `rz -y` overwrites and `rz -E` renames. A skipped file (`ZSKIP`) is reported in the Terminal.
- Ctrl-C calls `abort()`, which sends 10 CAN and 10 backspaces, the same bytes lrzsz sends. Then drop output until it is quiet (at least the `trzsz` `QUIET_AFTER_STOP`), and keep dropping chunks that still hold ZDLE-framed data. After a finished download, take the sender's closing `OO` before giving the screen back.
- Progress, timeouts (`timeout()` when no output comes), Broadcast, `set_broadcasting`, `queue_upload` and the Durable Terminal rules are the same as for `trzsz`.

### Uploads through a nested `ssh`

A `ssh` typed on a Jump host has a terminal on its input, so it reads `~` after a newline as its escape character. In data sent to `rz` that way, `\n~.` closes the inner connection and `\n~~` loses a byte. `zmodem2`'s escape table escapes CR but not LF, and its sender has no "escape every control character" option. The one open upstream change (codeberg PR 10, ESCCTL) does that only when the receiver asks, and plain `rz` does not ask. Ticket 277 therefore writes every raw LF that the sender emits before a `~` as ZDLE `J` instead. lrzsz and every other receiver decode it as LF, and hex headers never put a `~` after their LF. Hold a trailing LF until the next write shows what follows it. As built (ticket 277), a trailing LF is not held: the crate writes whole frames, so a write ends either with a hex header's trailer (sent as it is; the next frame starts with `*`, `O` or XON) or inside binary data, where the LF is always sent as ZDLE `J`. Holding it could stall a sender that waits for an answer. If upstream adds a sender-side switch, use that instead. If upstream stalls on something we need, vendor the crate under `THIRD-PARTY-NOTICES.md`, keeping its headers.

### Tests

- Install Debian's `lrzsz` package (bookworm 0.12.21-10+deb12u1, `/usr/bin/rz` and `/usr/bin/sz`) in `tests/sshd/Dockerfile`.
- Docker tests in `tests/in_terminal_transfer.rs`: upload and download are equal byte for byte, for binary files (every byte value, `\n~.` and `\n~~` in them), an empty file and a Chinese file name. Also: several files at once; through `ssh` from `jump` to `internal`; Ctrl-C both ways, after which `echo` shows a clean prompt with no protocol bytes; a declined download, after which the shell's later output shows; a name clash both ways; and a non-UTF-8 charset Host.
- Unit tests for the detector (split across chunks, a bad CRC, a header in a tmux `%output` line) and for the LF-before-`~` escape.

## Risks

- **tmux.** No ZMODEM goes through tmux: tmux draws the pane's output as a terminal and drops CAN, so the header never arrives whole and nothing starts. `rz` / `sz` in tmux show stray `**B0…` text and wait until stopped. `trz` / `tsz` remain the way inside tmux. Ticket 277 may add a hint when it sees that stray header.
- **One maintainer.** A pinned version, our own Docker tests and the vendoring fallback cover it.
- **Cancel residue.** Backspaces from the abort can reach the shell if the program has already exited. The Docker cancel test checks the prompt afterwards.
- **Durable replay.** Replayed output never starts a transfer, so a Durable Terminal restarted during a transfer may show the ring's binary bytes. Ticket 277 should drop replayed ZMODEM framing between a header and `ZFIN` / CAN.
- **Limits from the crate.** Files of 4 GiB or more and file names over 256 bytes (`sz -f` with a long path) fail with a message. Subpackets are 1 KiB, which keeps throughput below `trzsz`'s on fast links.
