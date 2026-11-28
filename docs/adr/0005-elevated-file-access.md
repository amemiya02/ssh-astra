# Elevated file access runs the Host's own sftp-server under sudo

A user who needs to change a root-owned file currently has to switch to a Terminal and use `sudo`. Elevated file access lets the File panel read and write as the user that `sudo` runs commands as (root unless the Host's sudoers changes `runas_default`), with `sudo` on the Host making the authorization decision. The app runs the Host's `sftp-server` binary with `sudo` on an SSH exec channel and speaks ordinary SFTP to it. It does not run shell commands as root and does not stage files for a later `sudo mv`. An elevated session therefore supports the same file operations as the normal File panel: listing, streaming reads and writes, rename, permissions and ownership. Root does not run a shell for the app, so a sudoers rule that allows only the `sftp-server` path also works. The password goes to `sudo` once per elevated session, through the channel's stdin. The app never keeps it.

## Starting an elevated session

1. **Probe.** One bounded exec (`exec_bounded`, 10 s, 4 KiB) runs a fixed script as the login user, wrapped in `exec /bin/sh -c '<script>'` so that bash, zsh, fish, dash and csh login shells all run it the same way. The script has no `'` or `!`. It looks for an executable `sftp-server` and tries these paths in order: the first absolute `Subsystem sftp` path in `/etc/ssh/sshd_config`, then `/usr/lib/openssh/sftp-server` (Debian, Ubuntu), `/usr/libexec/openssh/sftp-server` (Fedora, RHEL), `/usr/lib/ssh/sftp-server` (Alpine, Arch), `/usr/libexec/ssh/sftp-server` (openSUSE), `/usr/libexec/sftp-server`, `/usr/lib/sftp-server` and `/usr/local/libexec/sftp-server` (BSDs, custom builds). It finds `sudo` with `command -v sudo` and then runs `sudo -n -- <server> </dev/null`. `sftp-server` exits 0 when its stdin ends, so the result can be one of these lines:
   - `ready <sudo> <server>`: sudo needs no password.
   - `password <sudo> <server>`: sudo needs a password, or sudo refuses this user. The two cases look the same until the user answers the prompt.
   - `nosudo`
   - `noserver`

   The app accepts a path only if it matches `^/[A-Za-z0-9._+/-]+$`, so it never needs to be quoted in a login shell.
2. **Launch.** The app opens a new session channel without a PTY, environment variables or agent forwarding. It execs `exec <sudo> -n -- <server>` (ready) or `exec <sudo> -S -k -p '<marker>%p:' -- <server>` (password), where the marker is `SSHASTRA-SUDO-<16 random hex>:`, new for each launch. `sftp-server` gets no arguments, so a sudoers rule naming only its path matches. `-k` tells sudo to ignore cached credentials, so the prompt appears every time.
3. **Password.** The app reads stderr until the marker appears anywhere in it. This skips sudo's first-use lecture and sudo-rs's `[sudo: …] Password:` wrapping. The text that `%p` expands to between the marker and the next `:` is the account whose password sudo wants. This is the user, or root under `targetpw` / `rootpw`. The app asks `Prompter::sudo_password(SudoPasswordPrompt { host, user, asked_for, retry })`. In a single write it sends the answer followed by `\n` and the SFTP `INIT` packet. sudo reads the password one byte at a time up to the newline, so `sftp-server` receives `INIT` unchanged.
4. **Outcome.** An SFTP `VERSION` on stdout means the session is elevated. If another marker appears on stderr, the password was wrong. sudo may have consumed `INIT` as the next attempt, so the app closes the channel and launches again with `retry: true`. After three wrong answers, which matches sudo's default `passwd_tries`, it fails with `sudoPasswordIncorrect`. If the channel closes or exits before `VERSION`, sudo refused (for example, the user is not in sudoers, sudo-rs refuses without prompting, or the Host has `requiretty`). The app fails with `sudoRefused` and shows sudo's stderr with markers removed, capped at 2 KiB. A cancelled prompt closes the channel and fails as `cancelled`. Each stage has the 20 s handshake budget of waiting on the server, and the clock pauses while the prompt is open (`ssh::handshake`). A Host that asks a question other than the password, such as a PAM OTP, runs out the budget and fails as `sudoTimedOut` with sudo's output.
5. **Ruled out.** The app does not request a PTY, because it would corrupt the binary stream and echo the password. It does not put the password on the command line or in the environment, where `ps` could show it. It does not use askpass, `su`, `doas`, `pkexec` or `run0`, and it has no way to choose another target user (`-u`). Hosts with `requiretty`, or with no `sftp-server` binary (for example Alpine with only `internal-sftp`), get an error telling the user to install or allow it, and the panel stays closed.

## One sudo, many SFTP sessions

`SftpFs` opens extra SFTP sessions on new channels: scans (`folder_size`, `search_names`), the raw session used for `posix-rename@openssh.com`, and `private_home_directory`. On an elevated session, each extra channel would need its own sudo authorization and password. Instead, an elevated session runs exactly one `sftp-server`, and a core multiplexer (`files::SftpMux`) splits its stream into virtual streams. The multiplexer rewrites each request ID (every packet except `INIT`/`VERSION` carries one) and routes the reply back to the virtual stream that sent the request. It forwards the first `INIT` and replays the cached `VERSION` to later streams. When a virtual stream is dropped, the multiplexer discards replies still owed to it, so dropping a stream cancels it. The app closes the channel when the last stream drops, and `sftp-server` exits at EOF. `SftpFs` gets its streams from an `SftpSource`, either a subsystem channel on a Connection (today's behavior) or the elevated server. The rest of `SftpFs`, including atomic replacement and the 30 s request timeout, stays the same.

We rejected two alternatives. A single `SftpSession` with no raw session would lose `posix-rename` and make every replacement non-atomic. Keeping the password in memory to start more sudo processes would contradict "never kept."

Operations that `SftpFs` implements with `exec` run as the login user. On an elevated session these are `compress`, `extract_archive`, and later checksums, folder size by command and same-Host copy. They return their "unavailable" error, and the File panel hides them through the backend-capability mechanism that Limited file access introduces.

## Password handling

The app asks for the password each time an elevated session starts: when a File panel opens, when it reopens after a Connection drop, and for each single-shot save. It asks nothing if `sudo -n` succeeds. The password is never stored. It is not written to the CredentialVault, the Host or settings files, logs or diagnostics. The prompt has no "save" checkbox, and the app ignores `Secret.save`. The bytes go only to the channel's stdin, and the app drops the `Secret` after the write. Logs record only the outcome kind (`ready`, `password`, `elevated`, `incorrect`, `refused`, `timedOut`, `cancelled`), never stderr. sudo's own log on the Host records each launch.

## Entry points

- **Per Host.** `Host.elevatedFiles: bool` defaults to `false`; the Host editor shows it under Advanced. Adding it bumps the HostStore version with a migration step. Export, import and duplicate copy it, because it grants nothing: sudo still decides. ssh_config import leaves it off. When it is on, every File panel on the Host opens elevated. If elevation is cancelled or fails, the panel shows the error with **Retry** and **Open as `<user>`**, which opens an ordinary session for that panel until it closes. The panel never falls back to the user's own permissions silently.
- **Single-shot (Remote edit).** When an upload fails with `permissionDenied`, the Remote edit row offers **Save with sudo**. That command runs from the row's Window, so the prompt appears there. It opens a one-off elevated session, writes the current local bytes in place (truncate and write, so the inode keeps its owner, group and mode), and closes the session. The edit stays an ordinary edit. The next permission failure offers the button again. If the user cancels or the save fails, the edit stays in `uploadFailed` and can be tried again.
- **sudoers.** These rules apply to both entry points. A target whose canonical path is `/etc/sudoers` or `/usr/local/etc/sudoers`, or a direct child of `/etc/sudoers.d/` or `/usr/local/etc/sudoers.d/`, is validated first. The app writes the candidate bytes to a file in the app's private home directory (`private_home_directory`, 0700) over the user's own SFTP session. It then runs `visudo -c -f <file>` as the login user through the bounded exec, trying `command -v visudo`, then `/usr/sbin/visudo`. This works without privileges with both sudo and sudo-rs. Then it deletes the candidate. If visudo exits non-zero, the save fails with visudo's output and nothing is replaced. If validation passes, the elevated session writes a sibling `.<name>.sshastra-<id>` (sudo's `includedir` skips names containing `.`), copies the original's mode, uid and gid to it, and moves it over the target with `posix-rename`. If anything fails, it removes the sibling. Only the edited file is validated, not the whole policy.

## Ownership, Agent access and other features

- An elevated session belongs to exactly one File panel (its `FsRegistry` entry is marked elevated and the IPC result says so) or to one single-shot save. It is never stored in `ConnectionManager` (`open_sftp`, `live_sftp`, `sftp_for_connection`) or on the `Connection`. It keeps its Connection alive and ends when that Connection ends.
- **Agent access never uses an elevated session.** The agent tools open their own subsystem session from a `Connection` (`SftpFs::agent_list`, `SftpFs::agent_read`, and `connection.open_sftp()` for approved writes). They therefore run as the login user by construction. When `scan` moves onto `SftpSource`, these entry points keep taking a `&Connection` and always use the subsystem source. No MCP tool or argument starts elevation, and `docs/adr/0002` is unchanged. Required test: with an elevated File panel open on a Host, `read_file` of a root-only file and `list_directory` of `/root` fail as they would without it.
- Transfers that start in an elevated panel run on that panel's session. Their `OpenRemote` looks up the panel's `FsId` and returns `notConnected` once the panel closes, so what the user sees is what moves. Their rows carry the elevated marker. Replacing an existing file through a transfer creates a new root-owned file with the server's default mode. Only Remote edit saves keep an existing file's owner and mode.
- A Remote edit opened from an elevated panel uploads through that panel's session. The edit's identity includes elevation (Host, path, elevated), so an ordinary edit and an elevated edit of the same path are separate. After the panel's session ends, an upload fails and offers **Retry** and **Save with sudo**.

## How the UI marks it

These are specified in `DESIGN.md` using existing semantic tokens. No colour token is added.

- **Marker.** While the File panel is elevated, its header shows a persistent "sudo" badge and its breadcrumb root segment is tinted. Transfer rows and Remote edit rows that use an elevated session show the badge.
- **Existing confirmations.** The dialogs for delete, rename, move, permissions, ownership, and the transfer conflict dialog show the line "Runs as root through sudo on `<Host>`".
- **Extra confirmations, only while elevated:**
  1. Dropping OS files onto the panel, or starting an upload into it, asks first and shows the item count and destination.
  2. Moving entries by drag, or by cut and paste, asks first.
  3. The conflict dialog offers no **Overwrite all**. Each overwrite is answered on its own, and **Skip all** stays.
  4. Delete has no way to turn off its confirmation.

  New files and folders, downloads, and saves of a Remote edit the user opened do not ask.

## Prototype

The probe script used (the app wraps it in `exec /bin/sh -c '…'`):

```sh
for p in "$(sed -n "s/^[[:space:]]*[Ss]ubsystem[[:space:]][[:space:]]*sftp[[:space:]][[:space:]]*\(\/[^[:space:]]*\).*/\1/p" /etc/ssh/sshd_config 2>/dev/null | head -n 1)" /usr/lib/openssh/sftp-server /usr/libexec/openssh/sftp-server /usr/lib/ssh/sftp-server /usr/libexec/ssh/sftp-server /usr/libexec/sftp-server /usr/lib/sftp-server /usr/local/libexec/sftp-server; do
  case "$p" in /*) [ -x "$p" ] || continue ;; *) continue ;; esac
  s=$(command -v sudo) || { echo nosudo; exit 0; }
  if "$s" -n -- "$p" </dev/null >/dev/null 2>&1; then echo "ready $s $p"; else echo "password $s $p"; fi
  exit 0
done
echo noserver
```

We ran that probe and a client that follows steps 2 to 4 over `ssh -T` exec channels (stderr separate, no PTY). It ran on stock container images in which `sudo` and an `sftp-server` package are installed (aarch64, 2026-11). The probe found the server path, and the client waited for the marker, answered, and then listed root's 0700 `/root` over SFTP. A wrong password produced a second marker, a NOPASSWD user went straight to `VERSION`, and `visudo -c -f` worked as an ordinary user on a candidate file. A sudoers rule that allows only the server path also worked. The script gives the same result when the outer shell running `exec /bin/sh -c '…'` is `sh`, `bash`, `zsh` or `fish`.

| System | sudo | `sftp-server` found at | Notes |
| --- | --- | --- | --- |
| Debian 13 | 1.9.16p2 | `/usr/lib/openssh/sftp-server` | |
| Ubuntu 24.04 | 1.9.15p5 | `/usr/lib/openssh/sftp-server` | |
| Ubuntu 25.10 | sudo-rs 0.2.8 | `/usr/lib/openssh/sftp-server` | The prompt wraps the marker. A user not in sudoers is refused without a prompt. |
| Fedora 42 | 1.9.17p1 | `/usr/libexec/openssh/sftp-server` | The lecture is printed before the marker. |
| Rocky Linux 9 | 1.9.17p2 | `/usr/libexec/openssh/sftp-server` | The lecture is printed before the marker. |
| Alpine 3.22 | 1.9.17p2 | `/usr/lib/ssh/sftp-server` | The lecture is printed before the marker. Requires `openssh-sftp-server`. With only `openssh-server` (`internal-sftp`) the probe says `noserver`. |
| openSUSE Tumbleweed | 1.9.17p2 | `/usr/libexec/ssh/sftp-server` | `Defaults targetpw`: `%p` reports `root`, so the prompt asks for root's password. |

## Consequences

- The work splits into the two follow-up tickets.
  - **Per-Host File panel (257):**
    - `ssh/elevated.rs`: probe, launch, and the prompt loop.
    - `files::SftpMux` and `SftpSource`.
    - `Prompter::sudo_password` with a default `None`, a `PromptRequest::SudoPassword` variant, and copy in three languages.
    - New error kinds `sudoUnavailable`, `sftpServerNotFound`, `sudoPasswordIncorrect`, `sudoRefused`, `sudoTimedOut`.
    - `Host.elevatedFiles` and its migration.
    - Marking and confirmations, plus `DESIGN.md`.
    - The test image installs `sudo` and adds one user who needs a password and one NOPASSWD user.
    - Extend `tests/credential_vault.rs` to check that the sudo password appears in no file and no vault entry.
    - The Agent access test above.
  - **Single-shot save and sudoers (258).**
- An elevated File panel prompts again after every Connection drop. This is the cost of never keeping the password.
- `requiretty` Hosts, PAM questions other than the password, Windows Hosts and other elevation tools stay unsupported.
