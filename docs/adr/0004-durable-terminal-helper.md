# Durable Terminal through a helper on the Host

A Durable Terminal keeps its shell running on the Host when the Connection drops, the laptop sleeps or SSH Astra quits, and the app later attaches to the same shell again and receives the output it missed. To do this, SSH Astra uploads a small helper program to the Host and starts one helper process per Durable Terminal. The helper detaches from the SSH login session and holds the PTY. It records output in a bounded ring buffer and numbers every byte. It serves the app on a Unix socket that only the user can open. The app reaches the socket over the Connection with an OpenSSH `direct-streamlocal@openssh.com` channel. A Durable Terminal is off by default and is turned on per Host. The helper runs on Linux x86-64 and arm64.

The prototype for ticket 310 showed that this works with the SSH library we already use. `russh` 0.65.2 has `Handle::channel_open_direct_streamlocal`. A test against the Docker `ssh` service started a shell through the helper, ended the SSH session, connected again, and attached to the same shell process. The output arrived without gaps from the offset the client had reached. A static helper built with `std` and `libc` is about 450 KB per architecture (measurements below).

We rejected running the shell inside `tmux` or `screen` on the Host, because many servers have neither and the app cannot install them. They would also change the user's own tmux setup, they conflict with tmux view (theme 26), and their screen redraw replaces the exact byte stream that Terminal logs, Shell integration and screen history restore rely on. We rejected `nohup` or `setsid` without a PTY, because interactive programs need a terminal. A UDP protocol in the style of mosh is outside the spec, which excludes new connection protocols. We also rejected one long-running daemon per user that holds every Terminal, because a single crash would end every Durable Terminal and the daemon would need its own lifecycle. One process per Terminal ends with its shell.

## The helper

- It is a Rust crate, `src-tauri/crates/sshastra-terminal-helper`, using only `std` and `libc`. It builds for `x86_64-unknown-linux-musl` and `aarch64-unknown-linux-musl` as a fully static executable, so it does not depend on the Host's glibc version. The Linux code is behind `cfg(target_os = "linux")`. On other platforms the crate builds a stub, so `cargo test --workspace` still builds everywhere. The ring buffer, the frame codec and the flow control are plain modules that are tested on every platform. PTY and socket tests run only on Linux, both in CI and in the Docker tests.
- The workspace `Cargo.toml` defines a `helper` profile that inherits `release` and sets `opt-level = "z"`, `lto = true`, `codegen-units = 1`, `panic = "abort"` and `strip = true`. Linking uses `rust-lld` with Rust's self-contained musl (`CARGO_TARGET_<TRIPLE>_LINKER=rust-lld`). This needs no C cross-toolchain. The prototype built both architectures from a Linux arm64 host this way, and ticket 311 did the same from a macOS arm64 host (Rust 1.98.1). A Windows host is not checked yet: rustup ships `rust-lld` and the musl targets' self-contained C runtime there as well, so the same build should work after `rustup target add`; if it does not, build the helpers inside the `rust` Docker image there. `pnpm helper:build` builds both binaries into `src-tauri/crates/sshastra-terminal-helper/dist/sshastra-terminal-{x86_64,aarch64}`, which git ignores.
- It runs one single-threaded `poll(2)` loop over the PTY master, the listening socket, the attached client, and a self-pipe for signals. It uses no async runtime and no worker threads.

### Start

`sshastra-terminal-<hash> start <id> <cols> <rows>` runs on an exec channel through the bounded exec entry, with a 10 s timeout.

1. It checks `~/.sshastra` and `~/.sshastra/run` (it uses `getpwuid(getuid())->pw_dir`, not `$HOME`; a static musl binary has no NSS modules, so for a user only a directory service such as LDAP knows, it falls back to the `$HOME` and `$SHELL` that sshd set). It creates them with mode 0700 if they are missing. It refuses to start if either one is a symlink, belongs to another user, or has group or other permission bits it cannot clear.
2. It forks, calls `setsid`, and forks again, so the helper is in a new session with no controlling terminal and is not a child of `sshd`. sshd ending the login session or sending `SIGHUP` to it does not reach the helper. The daemon points its stdin, stdout and stderr at `/dev/null` before doing anything else, so the exec channel ends as soon as the first process exits. It ignores `SIGHUP` and `SIGPIPE`.
3. It opens a PTY (`openpty`) with the given size and starts the user's login shell from `pw_shell`, as `argv[0] = "-<name>"`, in the home directory, in a new session with the PTY as its controlling terminal. It sets `TERM=xterm-256color` and removes `SSH_TTY`. Other variables are inherited from the exec channel. In particular, `SSH_CONNECTION` and any forwarded `SSH_AUTH_SOCK` refer to the first Connection and go stale after a reattach, as in tmux. Agent forwarding inside a Durable Terminal therefore works only until the first reattach.
4. It binds `~/.sshastra/run/<id>.sock`, sets its mode to 0600, and then prints `ready <absolute socket path> <shell pid>` on the exec channel. Any other output, or a non-zero exit status, is a start failure, and its first line of stderr is the reason.

`<id>` is 16 lowercase hex digits (64 random bits) generated by the app. It is the Durable Terminal's identity and is separate from the pane id. The pane keeps the id in the saved workspace, so a restarted app knows which Durable Terminal to attach to.

### While running

- **Output and offsets.** Every byte read from the PTY gets the next offset, a `u64` that starts at 0 when the shell starts. The ring buffer holds the last 4 MiB (`RING_BYTES`; tests pass a smaller size with the hidden `--ring <bytes>` option, and use `--dir <path>` instead of `~/.sshastra` and `--watch-ms <ms>` for the socket check below). With a ring under 4 MiB the flow-control window is a quarter of the ring. When it is full, the oldest bytes are dropped and the oldest available offset moves forward.
- **Flow control.** While a client is attached, the helper sends output only while `sent − acked < 1 MiB`, where `acked` is the client's last `ACK`. When the unsent bytes in the ring reach `RING_BYTES − 1 MiB`, the helper stops reading the PTY. The program then blocks on its next write, as it would on an ordinary slow Terminal, and an attached client never loses output. With no client attached, the helper keeps reading the PTY and overwrites the oldest bytes, so a detached program never blocks. A later attach then reports the missing range. This extends the acknowledgement of theme 13. The core sends `ACK` once the front end has acknowledged those bytes. Until theme 13 lands, the core acknowledges bytes once it has passed them to the Terminal's Channel.
- **One client at a time.** A new attaching client takes over. The previous one receives `TAKEN_OVER` and is closed, and the app shows that tab as attached elsewhere. Two Windows or two computers therefore never type into one shell without knowing.
- **Watching its socket.** Once a minute, the helper checks that `run/<id>.sock` still exists and is still its own socket (the same device and inode). If it is gone, the helper ends the shell as `TERMINATE` does. Deleting `~/.sshastra`, by hand or with Clear, therefore leaves no process behind.

### End

The Terminal ends when the shell exits, when the app sends `TERMINATE`, or when the helper receives `SIGTERM`. For `TERMINATE` and `SIGTERM`, the helper sends `SIGHUP` to the shell's process group and to the PTY's foreground process group, as closing a terminal does, then sends `SIGKILL` after 5 s if the shell has not exited. It then writes `run/<id>.exit` (mode 0600) containing the exit code as decimal text (the exit status, or 128 + the signal number), sends `EXIT` to an attached client, removes `<id>.sock`, and exits. The app reads `<id>.exit` when the socket is gone, shows the status, and deletes the file. A socket that refuses connections with no `.exit` file means the helper was killed or the Host restarted. The app shows "ended" with no status and removes the stale socket.

## Where it lives on the Host

```
~/.sshastra/                       0700
  bin/sshastra-terminal-<hash16>   0700, the helper; <hash16> = first 16 hex digits of its SHA-256
  run/<id>.sock                    0600, one per running Durable Terminal
  run/<id>.exit                    0600, exit code of one that ended
```

- `~/.sshastra` is visible to the user, belongs to them, and can be removed with one command. `/tmp` is shared, and cleaners such as `systemd-tmpfiles` delete old sockets there. `$XDG_RUNTIME_DIR` is removed when the user's last session ends, which defeats the purpose. `~/.cache` is meant to be disposable.
- Linux limits a socket path to 107 bytes. `<home>/.sshastra/run/<16 hex>.sock` is the home path plus 37 bytes, so the home path can be up to 70 bytes. For a longer home path, the option is unavailable on that Host, with that reason.
- **Upload.** On first use, or when `bin/` lacks the hash for this app version, the app runs `umask 077 && mkdir -p ~/.sshastra/bin && cat > <bin>.<random>.tmp && chmod 700 <bin>.<random>.tmp && mv -f <bin>.<random>.tmp <bin>` on an exec channel and streams the binary as stdin. SFTP is not used, so this also works where the File panel cannot. Binaries from older app versions stay until Clear, because a running Durable Terminal may still use one.
- **Verification.** Before the first start on each Connection, the app reads the binary back with `cat` through the bounded exec entry (a limit of the expected size + 1 and 10 s). It computes the SHA-256 locally and compares it with the embedded binary's hash. On a mismatch it does not run the file. It deletes the file, uploads it again once, and if the second check also fails it refuses with "the helper on this Host was changed". It never relies on the Host's `sha256sum`. The result is cached on the Connection.
- **Embedding.** The core embeds both binaries with `include_bytes!` when a build script finds them in `dist/` (it sets the `terminal_helper` cfg). Their hashes are computed from the embedded bytes, so the hash the app trusts is the hash of the bytes it uploads. A build without the binaries, such as a plain dev build, reports Durable Terminal as unavailable with "not included in this build". The release workflow builds the helpers in one Linux job, passes them to every platform job, and checks in `scripts/release-check.ts` that each installer's embedded hashes match the published helper artifacts (ticket 315).

## Talking to the helper

- **Channel.** `Connection::open_direct_streamlocal(path)` (beside `open_direct_tcpip`) opens `direct-streamlocal@openssh.com` to the socket. OpenSSH has supported this channel since 6.7. It requires `AllowStreamLocalForwarding` (default `yes`) and no `DisableForwarding`. sshd opens the socket as the authenticated user, so file permissions decide who can connect.
- **Fallback.** If the channel open is refused (for example, an administrator set `AllowStreamLocalForwarding no`), the app runs `sshastra-terminal-<hash> attach <id>` on an exec channel with no PTY. That mode relays its stdin and stdout to the socket unchanged and exits when either side closes. The bytes and frames are the same, so the rest of the core does not distinguish between the two paths. The app remembers per Connection which path worked.
- **Authentication.** The socket's directory is 0700 and the socket is 0600. On every accepted connection, the helper also checks `SO_PEERCRED` and closes it unless the peer's uid is its own. There is no extra token. Only processes of the same user or root can reach the socket, and both could already read the helper's memory.
- **Probe.** The first Durable Terminal on a Connection runs one bounded probe, `uname -sm; printf '%s\n' "$HOME"`. Only `Linux x86_64` and `Linux aarch64` (or `arm64`) continue. Every other answer, including macOS, FreeBSD, other CPU architectures and Windows, leaves this Host's Terminals as ordinary ones, and the Host editor explains why.

### Frames (protocol version 1)

Each frame is `kind: u8`, `length: u32` little-endian, then `length` bytes of payload (at most 64 KiB). Integers are little-endian.

| From | Kind | Name | Payload |
|---|---|---|---|
| app | 1 | `HELLO` | `version: u16`, `mode: u8` (0 attach, 1 peek), `from: u64`, `cols: u16`, `rows: u16` |
| app | 2 | `INPUT` | bytes for the PTY |
| app | 3 | `RESIZE` | `cols: u16`, `rows: u16` |
| app | 4 | `ACK` | `offset: u64`, all output before it has been consumed |
| app | 5 | `TERMINATE` | empty |
| helper | 1 | `WELCOME` | `version: u16`, `start: u64`, `oldest: u64`, `next: u64`, `pid: u32`, `startedAt: u64` (Unix ms), `attachedElsewhere: u8` |
| helper | 2 | `OUTPUT` | `offset: u64`, bytes |
| helper | 3 | `EXIT` | `code: i32` |
| helper | 4 | `TAKEN_OVER` | empty |
| helper | 5 | `ERROR` | UTF-8 reason, then the helper closes |

- The app sends `HELLO` first. The helper answers within 5 s or closes the connection. `start = clamp(from, oldest, next)`. Replay starts at `start`, and live output follows it with no gap or duplicate. `start > from` means bytes `from..start` were overwritten. The core reports them as a `TerminalEvent::OutputGap { missing }` and the front end inserts a "some output is missing" line there. Any later `OUTPUT` whose offset is past the expected one is a gap in the same way.
- An attach applies `cols`/`rows` at once, so a full-screen program redraws for the current window. `peek` returns `WELCOME` and closes without taking over. The Durable Terminal list (story 175) uses it.
- A helper accepts only its own `version`. Otherwise it sends `ERROR` with its version. The app speaks every protocol version it has shipped. When the protocol changes, the version goes up, the binary (and so its hash) changes, and the core keeps the old reader for helpers that are still running.

## In the core and the app

- `Host.durableTerminal: bool` defaults to `false`. Ticket 312 adds it with a HostStore version step and an upgrade fixture. It is a portable field (ADR 0003). The Host editor shows it with a note that the app will place files in `~/.sshastra` on the Host. It is not offered for Temporary Hosts or Local terminals. It works through Jump hosts and ProxyCommand, because the channel rides on the Host's own Connection.
- A Durable Terminal is a `RemoteTerminal` whose shell is a `DurableShell` (helper start or attach) instead of a `RemoteShell` (a session channel with a PTY). It keeps the same `Terminal` trait, the same Channel to the front end, and the same `ReconnectPolicy`. When its Connection drops, `recover` reconnects and attaches with `from` = the offset after the last byte received, and reports `ConnectionState::Resumed` instead of `Connected` (which means a new shell). If the helper is gone, the Terminal ends with the exit code from `<id>.exit`, or with "ended" and no code. It never starts a new shell in its place.
- **Offsets are shared.** For a Durable Terminal, the core's Terminal output offset (theme 26 screen history restore) is the helper's offset. It counts raw bytes before ShellOutput hides anything. After an app restart, the front end restores the saved screen at offset X, and the core attaches with `from = X`. No second offset space exists. Open point for tickets 312 and 313: `terminal::OutputBuffer` (ticket 308) counts the bytes sent to the screen, after transcoding and Shell integration hiding, so its offsets are not the helper's for the same output. The helper's offsets are raw PTY bytes (documented in its `protocol` module); the core must either keep the helper's offset beside its own or map between them.
- **Shell integration** is typed in once, when the helper starts the shell. A reattach never types it again, and the parser continues on the replayed bytes. `post_login_command` and `initial_cwd` also apply only at start.
- **Terminal logs and Recordings** continue across a reattach. The core writes each offset at most once, so replayed bytes it already logged are skipped.
- **Leaving.** App exit, a Connection drop, and closing a Window detach Durable Terminals without ending them. Closing the tab asks whether to detach or end (ticket 314). Ending sends `TERMINATE`.
- **Clear app files on this Host** (Host menu, story 177) first shows what is there: `bin/` files with their sizes, and running Durable Terminals found by `peek`. It sends `TERMINATE` to each running one (a 3 s budget in total), then runs `rm -rf -- ~/.sshastra` through the bounded exec entry. A helper that missed `TERMINATE` ends within a minute, because its socket is gone. Ticket 314's Docker test checks that no file and no `sshastra-terminal` process remains.
- **Limits we accept.** If `systemd-logind` runs with `KillUserProcesses=yes`, it kills the helper with the user's last session. The `.exit` file then records the signal, as it would for tmux. A home directory mounted `noexec` makes start fail with that reason. Both are explained in the error copy, and the app does not work around them.

## Agent access

ADR 0002 does not change. A Durable Terminal open in a tab is an ordinary Terminal for Agent access. Its Host's permission, its listing, and `read_terminal` work as for any other Terminal. A detached Durable Terminal has no Terminal in the app, so Agent access cannot see it. No MCP tool lists, attaches to, ends, or clears Durable Terminals. The theme 27 sensitive-path table includes the remote `~/.sshastra/`, so an agent can neither read nor replace the helper binary or its sockets through `read_file`, `list_directory` or `write_file`, at any permission level. The helper accepts frames only from processes of its own user. It does nothing except relay that one shell's PTY, so it adds no way to run commands on the app's behalf.

## Prototype measurements

These are from ticket 310. The prototype branch is `prototype/310-durable-terminal`, and the code there is throwaway.

| Build | Size |
|---|---|
| `aarch64-unknown-linux-musl`, `opt-level = "z"`, LTO, `panic = "abort"`, stripped | 462,992 bytes (452 KiB) |
| `x86_64-unknown-linux-musl`, same settings | 444,200 bytes (434 KiB) |
| Ticket 311's helper (`pnpm helper:build` on macOS), `aarch64` | 398,048 bytes (389 KiB) |
| Ticket 311's helper, `x86_64` | 444,224 bytes (434 KiB) |

The prototype built with Rust 1.98 in a Linux container. `rust-lld` linked the x86-64 binary on an arm64 host with no C cross-toolchain. Both binaries together add under 1 MiB to the app. The prototype test (`tests/durable_terminal_prototype.rs` on that branch) also checked these behaviours:

- `start` returns once the socket listens, and the directory and socket modes are 0700 and 0600.
- The shell's pid is the same before and after the SSH session ends.
- A loop that kept printing while detached is replayed from the client's offset with no missing line, then continues live.
- `exit 7` reaches the attached client as `EXIT 7`, and a later client still learns it.
- A 4 KiB ring overwritten while detached reports `oldest > 0`.

It did not exercise the exec fallback, flow control or `TERMINATE`. The prototype used threads and a mutex for brevity. The production helper uses the `poll` loop described above.

## Consequences

- Ticket 311 builds the crate, the frame codec, the ring buffer, flow control, start, end and the socket watch, with the tests the ticket lists. Ticket 312 adds the Host field, the probe, upload and verification, `DurableShell`'s start path and the `open_direct_streamlocal` channel. Its Docker tests need a compose service with `AllowStreamLocalForwarding no` for the exec fallback. Ticket 313 covers reattach, gaps, `Resumed` and exit status. Ticket 314 covers states, the list, the close question and Clear. Ticket 315 covers release builds and hash checks.
- The Docker tests and `pnpm e2e:build` need the helper built first (`pnpm helper:build`). Without it, Durable Terminal tests skip, unless `SSHASTRA_DOCKER_TESTS=require` is set, in which case they fail.
- Each Durable Terminal costs the Host one small process and up to 4 MiB of memory for as long as it runs.
