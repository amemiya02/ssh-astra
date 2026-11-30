# Performance baselines

One row per measurement, newest last. Compare a new release against these before shipping; a large jump needs a reason.

## 0.1.0 method and results

- **Build:** `pnpm tauri build --bundles app,dmg --config '{"bundle":{"createUpdaterArtifacts":false}}'` on the host architecture (the release workflow builds a universal macOS binary, roughly twice the size of one architecture). Turning off updater artifacts only skips the signed `.app.tar.gz`; it does not change the app.
- **Sizes:** the `.dmg` file (`stat -f %z`), the `.app` bundle on disk (`du -sk`) and its executable (`Contents/MacOS/sshastra`).
- **Idle memory:** start the bundle's executable with a throwaway `HOME` (so it uses default settings and never touches real Hosts), which opens one Local terminal; leave it untouched for 30 s; then read RSS with `ps -o rss=` for the app process and for the three WebKit processes it started (`com.apple.WebKit.WebContent`, `.GPU`, `.Networking`, found as the WebKit processes that were not running before launch). RSS counts shared pages in each process, so the total overstates what the app alone costs; it is a stable number to compare, not an exact one. The startup update check runs as usual (it finds no release).

| Date | Version | Machine | `.dmg` | `.app` on disk | Executable | Idle RSS: app | Idle RSS: WebKit (content + GPU + network) | Idle RSS total |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-18 | 0.1.0 | Apple M2, macOS 27.3, aarch64 build | 9.2 MiB (9,676,284 B) | 23.4 MiB | 22.4 MiB | 77.6 MiB | 43.3 + 20.5 + 4.4 MiB | 145.8 MiB |

Not measured yet: Windows `.msi` and Linux AppImage / `.deb` sizes (take them from the first release's assets), and idle memory on Windows and Linux.

### Durable Terminal helpers in the installers

From the first release built by the `helpers` job, every installer carries the Durable Terminal helper for Linux x86-64 and arm64 (ADR 0004), embedded in the app executable. Measured on 2026-11-30 from `pnpm helper:build` output (`helper` profile, static musl, Rust stable on the Apple M2); the installer figures are estimates from compressing the two helpers, not installers built with and without them. Take the real sizes from the release assets.

| Item | x86-64 helper | arm64 helper | Both |
| --- | --- | --- | --- |
| Uncompressed (added to each executable, per architecture slice) | 443.9 KiB (454,560 B) | 398.9 KiB (408,472 B) | 842.8 KiB (863,032 B) |
| `gzip -9` (about what a zlib `.dmg`, `.deb` or AppImage adds) | 223.3 KiB | 215.8 KiB | 439.2 KiB |
| `xz -9` | 188.3 KiB | 169.1 KiB | 357.4 KiB |

So each executable grows by about 0.84 MiB (the universal macOS executable by about 1.69 MiB, both slices), and each installer by roughly 0.4 to 0.45 MiB (the `.dmg` about twice that).

### PDF preview (pdf.js) in the front end

The File panel's PDF preview (#263) loads `pdfjs-dist` lazily, so it adds nothing to the first paint, but the front end bundled into every executable grows by two files. Measured on 2026-11-30 from `pnpm build` (Vite production build) on the Apple M2:

| File | Size | `gzip -9` |
| --- | --- | --- |
| `pdf.worker.min-*.mjs` (the pdf.js worker, an app file) | 1.27 MiB (1,327,591 B) | 385.1 KiB |
| `pdf-document-*.js` (the lazily loaded chunk) | 523.3 KiB (535,825 B) | 157.6 KiB |

So each executable grows by about 1.79 MiB, and each installer by roughly 0.53 MiB. Vite warns that the chunk is over its 500 kB limit; it is loaded only when a PDF is previewed.

## macOS performance benchmark

From the repository root, run `pnpm performance` with the usual [build prerequisites](../README.md#build-from-source), Docker Compose v2, and an unlocked macOS desktop. Keep the SSH Astra window visible and let other WebKit apps and build jobs finish before sampling. The command installs the locked dependencies, builds the normal release and debug E2E executables, starts a dedicated Compose project on dynamic loopback ports, and prints machine metadata and samples as JSON lines. To keep a copy, redirect stdout to a new file outside the checkout. Build and progress messages go to stderr. The sequential 100 ms transfers can take tens of minutes.

- **Startup** is measured on the normal release executable under five fresh, disposable home directories. With `SSHASTRA_MEASURE_STARTUP=1`, the app emits `SSHASTRA_HOME_FIRST_PAINT_MS` on stderr once, from Rust app entry until the first active Home frame has had a paint opportunity. A nested `requestAnimationFrame` and the return IPC add up to one frame plus IPC latency. The result is the median of five fresh processes with normal OS file caches.
- **Idle** runs each of Home, one Local terminal, and a held Connection with one auto-start Port forward in a fresh debug E2E process and disposable home. The forward echoes a message before sampling. After 5 seconds to settle, cumulative CPU time is sampled 15 seconds apart. CPU percentages are shares of one core. RSS is read at the end from the app and any WebContent, GPU, and Networking processes started since launch, with duplicate process roles rejected. Summing RSS counts shared pages more than once. The Local terminal is sampled focused, unfocused, and focused with cursor blink disabled as a control. The redraw counts include both the settle and sample intervals.
- **Terminal output** runs a generated 16 MiB of numbered ASCII lines through a real SSH PTY in a debug E2E build. Reported time runs from command submission to the marker appearing in xterm. The final eight lines are compared to the generated text, and the output IPC count and xterm's outstanding-parser byte count are recorded. RSS is sampled every 50 ms and again 5 seconds after the marker. The CPU delta covers the same workload window.
- **Additional Terminal workloads** measure RSS with 20 Local terminal tabs, verify each tab renders its own marker after switching, and count WebGL contexts still live. A fresh remote Terminal is also sampled before and after writing 12,000 lines into its 10,000-line scrollback. Finally, with the remote foreground process sleeping and the PTY in raw mode with echo off, the script pastes 32 MiB in 2 MiB chunks. It waits for IPC acknowledgement and samples RSS after each 8 MiB, then again after 5 seconds.
- **SFTP listings** run directly against `SftpFs` in a release build of `sshastra-core` on both plain and delayed OpenSSH. The median of five calls is reported for 10,000 regular entries, 1,000 regular entries, and 1,000 symlinks to regular files. The 1,000 regular entries provide a control for link resolution cost. The script verifies the entry counts and that every link resolved.
- **Transfers** use `TransferQueue` in the release core build. It uploads and downloads a 32 MiB file and a directory of 1,000 1 KiB files on each of the plain and delayed OpenSSH services. Time covers enqueue through completion and excludes fixture generation, SSH authentication, and final local readback. Every downloaded byte is compared with the source. The delayed service uses `tc netem` on outbound traffic to add 100 ms per round trip. Repeated SFTP `stat` calls on the two services show the latency each client observed. `pnpm performance:transfers` breaks transfers down further; see [Transfer speed](#transfer-speed).

To run the core listings or transfers independently, use the same Compose file and an isolated project. The `list`, `transfer`, `all` (both of those), and `layers` modes take the plain and delayed loopback ports; `-` skips a link. Tear down that project after the run to remove the remote scratch directories.

```bash
export SSHASTRA_IT_PROJECT=sshastra-perf-core
compose_file=src-tauri/crates/sshastra-core/tests/sshd/docker-compose.yml
docker compose -f "$compose_file" --profile performance up -d --build --wait ssh delayed
plain_port=$(docker compose -f "$compose_file" port ssh 22)
delayed_port=$(docker compose -f "$compose_file" --profile performance port delayed 22)
cargo run --locked --manifest-path src-tauri/Cargo.toml --release -p sshastra-core \
  --example performance -- list "${plain_port##*:}" "${delayed_port##*:}"
docker compose -f "$compose_file" --profile performance down
docker image rm "$SSHASTRA_IT_PROJECT-sshd"
```

### Results

The 2026-11-27 baseline is from the Apple M2 with 24 GiB RAM, macOS 27.3 (26C5047e), Docker Engine 29.9.2, and native arm64 builds in the `sshastra-roadmap-35` worktree. Application and core behavior comes from `cfdb149` (0.3.0) with the benchmark code committed as `49b9ae4`. The runs precede the integration of staged transfers, update deferral, and logging. Other builds ran on the machine during parts of the measurement.

| Date | Version | Machine | Home first paint, release median | Home idle, CPU / RSS | Local terminal idle, CPU / RSS | Held Connection + Port forward idle, CPU / RSS | Remote 16 MiB output |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-27 | 0.3.0 | Apple M2, macOS 27.3, arm64 | 1,625 ms | 0.40% / 186.5 MiB | 3.96% / 154.6 MiB, focused | 0.59% / 146.0 MiB | 19.73 s, final eight lines intact |

| Idle state | App CPU / RSS | WebContent CPU / RSS | GPU CPU / RSS | Networking CPU / RSS |
| --- | --- | --- | --- | --- |
| Home | 0.20% / 98.0 MiB | 0.13% / 66.6 MiB | 0.07% / 15.6 MiB | 0.00% / 6.3 MiB |
| Local terminal, focused | 2.01% / 90.0 MiB | 1.62% / 43.9 MiB | 0.32% / 16.9 MiB | 0.00% / 3.8 MiB |
| Held Connection + Port forward | 0.26% / 89.4 MiB | 0.26% / 44.5 MiB | 0.00% / 9.9 MiB | 0.07% / 2.2 MiB |

| Terminal workload | Results |
| --- | --- |
| 16 MiB output | 225.5 MiB RSS before, 285.2 MiB peak (101.3 MiB app), and 216.3 MiB after 5 s. 12,683 output IPC messages (642.7/s), 128 KiB peak awaiting xterm parsing, and 36.5% app CPU. |
| Cursor blink | 33 redraws and 3.96% total CPU while focused, 0 redraws and 2.83% with focus and blink off, and 0 redraws and 0.39% unfocused. |
| 20 Local terminal tabs | 270.6 MiB total RSS, 116.0 MiB above the single focused tab. 16 active WebGL contexts. Each of the 20 tabs redrew and showed its own marker. |
| Full scrollback | 0 to 10,000 scrollback lines. Total RSS increased 13.6 MiB, WebContent RSS increased 27.3 MiB. |
| Paste while the remote shell stops reading | App RSS at 0, 8, 16, 24, and 32 MiB acknowledged was 104.2, 135.7, 145.2, 136.5, and 151.8 MiB, respectively. After 5 s, app RSS was 129.1 MiB. |

| SFTP workload, five-call median | Plain OpenSSH | OpenSSH with 100 ms added RTT |
| --- | --- | --- |
| `stat` latency control | 3.0 ms | 111.7 ms |
| List 10,000 regular entries | 733.2 ms | 15,083.3 ms |
| List 1,000 regular entries | 75.5 ms | 1,882.4 ms |
| List 1,000 resolved symlinks | 55.7 ms | 3,613.6 ms |

| SFTP transfer | Plain OpenSSH | OpenSSH with 100 ms added RTT |
| --- | --- | --- |
| Upload 32 MiB | 14.99 s, 2.14 MiB/s | 19.00 s, 1.68 MiB/s |
| Download 32 MiB | 9.74 s, 3.29 MiB/s | 10.23 s, 3.13 MiB/s |
| Upload 1,000 × 1 KiB | 108.45 s, 9.22 KiB/s | 639.88 s, 1.56 KiB/s |
| Download 1,000 × 1 KiB | 25.24 s, 39.62 KiB/s | 489.04 s, 2.04 KiB/s |

### Terminal output backpressure

Output backpressure (the renderer acknowledges written output and the core pauses reading above 512 KiB unacknowledged) was compared on debug E2E builds (`pnpm e2e:build`) of `af3423f` (before) and the change (after), on the Apple M2 with 24 GiB RAM, macOS 27.3, and Docker Engine 29.9.2, against the plain `ssh` service. `measureTerminalOutput` in `e2e/support/performance-app.ts` runs two workloads in one remote Terminal: the 16 MiB bulk output described above, then `yes` with 64-byte lines for 3 s followed by Ctrl-C and a `printf` marker, timed from the Ctrl-C to the marker appearing in xterm. Each build ran three fresh app processes, one build after the other, while other builds and tests shared the machine, so single runs varied by up to a factor of three. The table gives medians of three runs.

| Date | Build | 16 MiB output, seconds to marker | 16 MiB peak RSS, total / app | Peak awaiting xterm parsing | Ctrl-C to next command | `yes` peak RSS, total / app |
| --- | --- | --- | --- | --- | --- | --- |
| 2026-11-28 | before | 22.87 s | 400.9 / 125.2 MiB | 118 KiB | 1.02 s | 370.4 / 116.5 MiB |
| 2026-11-28 | after | 10.31 s | 422.2 / 130.6 MiB | 118 KiB | 0.87 s | 449.1 / 117.5 MiB |

All runs showed the final eight lines intact. On loopback the debug build's renderer kept up with the server (xterm never had more than about 0.6 MiB waiting in any run), so neither build built up a backlog and the differences are within the noise. The bound matters when the renderer falls behind for longer, for example a faster link than Docker's loopback or a busy Window; then the core holds at most 512 KiB of unacknowledged output instead of queuing everything the server sends.

### Terminal output buffer

Each Terminal keeps its last 1 MiB of output in the core (`terminal::OutputBuffer`, numbered by output offset), which grows with output and never allocates past 1 MiB. It was measured on debug E2E builds (`pnpm e2e:build`) of `33dfc77` (after) and the same revision with the buffer recording turned off (control), on the Apple M2 with 24 GiB RAM, macOS 27.3. One fresh app process per build opened Local terminals under a throwaway `HOME`, settled for 5 s, and sampled the app process. **App footprint** is `footprint <pid>` (dirty memory, including compressed pages), which is where the buffer lives; macOS compression makes the app's RSS too noisy for a difference this size, so RSS is listed for reference only. The last state printed 2 MiB of text in each of the 20 Terminals, then went idle.

| Date | Build | 1 Local terminal idle, app footprint / app RSS | 20 Local terminals idle | 20 Local terminals idle after 2 MiB output each | Total RSS after output (app + WebKit) |
| --- | --- | --- | --- | --- | --- |
| 2026-11-28 | control | 31 / 117.9 MiB | 33 / 119.7 MiB | 39 / 114.5 MiB | 624.8 MiB |
| 2026-11-28 | after | 31 / 115.6 MiB | 33 / 117.8 MiB | 57 / 129.5 MiB | 673.0 MiB |

An idle Terminal that has printed only its prompt holds a few hundred bytes, so idle memory does not change measurably. A full buffer costs about 0.9 MiB per Terminal (18 MiB for 20). The worst case is 1 MiB per open Terminal.

### Linux Window memory

The debug E2E build opened one and then two idle Home Windows in the same app process in an isolated D-Bus session under Xvfb. Each state settled for 3 seconds before three samples were taken 500 ms apart. The median sums RSS for the app and its descendants, including WebKitGTK. Shared pages can contribute to more than one process. [Runner log](https://github.com/amemiya02/ssh-astra/actions/runs/46051755400/job/140684538043)

| Date (JST) | Revision | Runner | One Window | Two Windows | Change |
| --- | --- | --- | --- | --- | --- |
| 2026-11-28 | `ce93597` | Ubuntu 22.04.5 LTS, x64, AMD EPYC 9V45, 15,989 MiB RAM | 619.8 MiB | 967.4 MiB | +347.7 MiB |

## Transfer speed

`pnpm performance:transfers [both|plain|100ms] [rounds] [--large-only] [--queue-only]` measures transfers alone, from the repository root, on macOS or Linux with Docker Compose v2 and the OpenSSH client. It builds the core `performance` example in release mode, starts the plain and delayed OpenSSH services in a dedicated Compose project, runs each measurement once per round (default one round), and takes the project down afterwards. Stdout gets JSON lines; stderr gets progress and, at the end, the summary table below (medians over rounds). One round on both links takes over an hour, mostly for the small files on the 100 ms link. With `--large-only`, a round takes a few minutes. `--queue-only` measures only TransferQueue and OpenSSH's `tar` through `ssh`, which takes a few minutes per round with the small files.

The same 32 MiB file and 1,000 1 KiB files go through each layer in turn, so the layer where time goes shows up as the first one that is much slower than the one below it:

- **SSH channel:** an exec channel running `cat > /dev/null` (upload) or `head -c` (download), with the app's SSH settings and one cipher forced: ChaCha20-Poly1305 (the first choice of both clients) or AES-256-GCM, and once with a 16 MiB receive window instead of the 2 MiB default. This is the encryption and channel window ceiling.
- **SFTP library:** `russh-sftp` on its own channel, one handle per file, no staging or rename. With the app's settings (`SftpFs::session_config`: 16 requests in flight and 32 KiB writes until #245, 128 writes in flight since), and for the 32 MiB file also with 64 requests in flight, 256 KiB writes, and a 16 MiB window. Small files go one at a time and 16 at a time on one session.
- **TransferQueue:** the app's path, including the copy loop, staging, and publication. Every `RemoteFs` and `LocalFs` call it makes is counted and timed (the `calls` field), as is the time its reader and writer wait. Small-file rows divide the time per file by the round trip of an SFTP `stat` measured just before, giving round trips per file.
- **OpenSSH:** `ssh` channels with each cipher, `scp` (SFTP protocol), `scp -O` (the legacy protocol), `sftp -b`, and `tar` piped through `ssh` for the small files. All commands on a link share one multiplexed Connection per cipher, so none pays for a handshake; the app's transfers likewise reuse a Connection. Downloads are compared byte for byte with the source.

CPU is the benchmark process's user plus system time as a share of one core. It covers the client only; the server runs in the Docker VM.

### Transfer results

Measured on 2026-11-28 on the Apple M2 with 24 GiB RAM, macOS 27.3, Docker Engine 29.9.2 (8 VM CPUs), OpenSSH 10.5p1 client and OpenSSH 9.2p1 server, from `20353e9` plus the benchmark. Other agents' builds and Docker test suites ran on the machine throughout, with a load average between 28 and 290 on 8 cores. On the plain link every client's speed changed up to tenfold between rounds with that load, so plain numbers only compare clients measured within the same round. The 100 ms link varied about ±20%.

32 MiB file, MiB/s, median of five rounds (plain: three quieter rounds, load about 40). Each round ran every client on one link back to back. "vs scp" is the median over rounds of the speed relative to `scp` in the same round.

| Client | Plain up | Plain down | 100 ms up | 100 ms down |
| --- | --- | --- | --- | --- |
| OpenSSH `ssh` channel, ChaCha20-Poly1305 | 28.5 | 32.3 | 7.0 | 8.8 |
| OpenSSH `ssh` channel, AES-256-GCM | 30.5 | 45.2 | 9.8 | 10.5 |
| OpenSSH `scp` | 20.0 | 16.1 | 5.7 | 6.4 |
| OpenSSH `scp -O` | 39.7 | 26.6 | 6.7 | 5.2 |
| OpenSSH `sftp` | 26.5 | 17.4 | 4.9 | 5.1 |
| SSH channel, ChaCha20-Poly1305 | 60.4 | 50.2 | 10.0 | 7.4 |
| SSH channel, AES-256-GCM | 40.6 | 56.8 | 9.2 | 6.1 |
| SSH channel, ChaCha20-Poly1305, 16 MiB window | 55.4 | 37.0 | 9.6 | 8.9 |
| SFTP library, app settings | 51.0 | 40.2 | 4.0 | 6.4 |
| SFTP library, 64 in flight, 256 KiB writes, 16 MiB window | 36.5 | 46.3 | 10.7 | 7.3 |
| TransferQueue | 48.3 | 52.0 | 3.4 | 6.0 |
| TransferQueue vs scp | 297% | 167% | 62% | 97% |
| SFTP library, 64 in flight, 256 KiB writes, 16 MiB window vs scp | 225% | 159% | 185% | 105% |

1,000 × 1 KiB files, seconds. Plain: median of three quieter rounds, with one round at a load average of about 150 in parentheses. 100 ms: one round. TransferQueue requests per file come from the counted `RemoteFs` calls; each waits for the previous reply.

| Client | Plain up | Plain down | 100 ms up | 100 ms down |
| --- | --- | --- | --- | --- |
| OpenSSH `scp` | 9.4 (76.6) | 3.7 (35.4) | 503.4 | 626.6 |
| OpenSSH `scp -O` | 3.5 (4.1) | 2.8 (2.7) | 268.2 | 296.4 |
| OpenSSH `sftp` | 4.2 (6.6) | 10.1 (33.2) | 419.0 | 471.8 |
| OpenSSH `tar` through `ssh` | 0.3 (0.3) | 0.3 (0.2) | 1.1 | 0.9 |
| SFTP library, one file at a time | 1.7 (8.5) | 3.0 (7.0) | 324.7 | 454.8 |
| SFTP library, 16 files at a time | 0.3 (0.3) | 0.5 (0.4) | 26.8 | 45.3 |
| TransferQueue | 6.2 (29.8) | 4.1 (22.6) | 827.5 | 351.6 |
| TransferQueue requests per file | 6 | 3 | 6 | 3 |

### Where transfer time goes

- **Encryption** is not a bottleneck. The client used at most 30% of one core, also in the fastest runs (112 MiB/s over an AES-256-GCM channel took 19%), and neither cipher was consistently faster. Nor is the copy loop: its local reads took 0.1–3.5 ms per 256 KiB chunk, a few percent of each transfer, while SFTP writes stayed in flight.
- **Large files on loopback** are limited by the link. SSH Astra's bare channel, SFTP library and TransferQueue all ran at 40–60 MiB/s, faster than `scp` in the same rounds (TransferQueue 297% up, 167% down).
- **Large uploads with latency** are limited by the SFTP library's write pipeline. It keeps 16 writes of 32 KiB in flight, 512 KiB per round trip, which caps a 100 ms link at 4.7 MiB/s. The library measured 4.0 MiB/s and TransferQueue 3.4 MiB/s (62% of `scp`). With 64 requests and 256 KiB writes in flight, the library reached 10.7 MiB/s (185% of `scp`). About 10 MiB/s is the ceiling of that link for every client, bare channels included.
- **Large downloads with latency** are at par: TransferQueue measured 97% of `scp`. The 16 reads in flight already ask for 4 MiB, more than the 2 MiB receive window. A 16 MiB window raised the bare channel from 7.4 to 8.9 MiB/s.
- **Small files** are limited by round trips. TransferQueue copies the files of a folder one after another, and every request waits for the previous reply. An upload makes six such requests (`stat` of the destination, `lstat` of the staging sibling, exclusive create, the write's reply, close, rename into place) and a download three (open, the read, and a second read that finds the end). At 100 ms that is 0.8 s per uploaded file and 0.35 s per downloaded one. On loopback at low load, the 1,000 files took 6.2 s up and 4.1 s down, within the 10 s target. Under heavy load, each request took about 5 ms instead of 1 ms, which raised the times to 30 s and 23 s. Staging and publication add two of the six upload requests but no measurable time for a large file.
- **Parallel small files:** the library with 16 files in flight on one SFTP session moved the 1,000 files in 0.3–0.5 s on loopback and in 27–45 s at 100 ms, 10 to 12 times faster than one file at a time and 8 to 31 times faster than TransferQueue. A `tar` stream through one exec channel took about 1 s at 100 ms. On loopback it was no faster than 16 files in flight.

### Directions for transfer speed work

1. **Large files (≥ 80% of `scp`):** keep at least 2 MiB of writes in flight per upload, for example 64 requests with `russh-sftp` `Config.max_concurrent_writes`, writes up to the server's advertised `limits@openssh.com` length, or both. Size the copy loop's chunk to whole writes: each 256 KiB chunk now becomes eight full writes and one small remainder (1,152 writes for 32 MiB). A 16 MiB receive window is a smaller gain for downloads on slow links. Only the 100 ms upload is below target today, and the change measured above it. Buffers in flight exist only while a file uploads, so idle memory is unaffected.
2. **Small files in parallel:** run several files of a folder at once on the shared SFTP session. 16 in flight measured 8 to 31 times faster than TransferQueue at 100 ms, and well under the 10 s target on loopback even under heavy load. Cut sequential requests per file too. Send close without waiting for the write's reply, take destination existence from one listing of the target folder instead of a `stat` per file, skip the staging `lstat` when no partial is recorded, and stop reading at the known size instead of probing for the end.
3. **Packed folder transfer:** worthwhile only with latency. At 100 ms, an archive stream moved 1,000 files in about 1 s, compared with 27–45 s for 16 files in flight. On loopback it gained nothing. Build it after parallel transfers, then measure again with `pnpm performance:transfers`.

### Parallel files in a folder

A folder's transfer copies up to the concurrency setting's number of its files at once (default 3), fewer when the server's `limits@openssh.com` handle limit would not fit every running transfer. While it is the only transfer running, one listing of each destination folder replaces a `stat` of each destination file and an `lstat` of its staging sibling (a new folder needs no listing), and each file copies the size the walk found instead of reading until the end. That leaves three requests per uploaded file (exclusive create, close after the write, rename into place) and two per downloaded file (open, read).

Measured with one round of `pnpm performance:transfers` on the Apple M2 before and after the change. Before is `dac86a3` on the plain link only; the 100 ms before column is the #244 round above (`20353e9`, same queue code for small files). After is `53c0ea8` on both links, at the default concurrency of 3. Other agents' builds ran throughout: the plain link's SFTP `stat` round trip was 0.38 ms before (load average 28) and 1.17 ms after (load average 69), so the plain columns compare best through "vs `scp`", measured in the same round. Round trips per file divide the time per file by that `stat` round trip; #244 did not record it for its 100 ms round.

| 1,000 × 1 KiB | Plain before | Plain after | 100 ms before | 100 ms after |
| --- | --- | --- | --- | --- |
| Upload, seconds | 2.8 | 4.0 | 827.5 | 148.8 |
| Upload, round trips per file | 7.4 | 3.4 | — | 1.4 |
| Upload vs `scp`, same round | 39% | 44% | 61% | 293% |
| Download, seconds | 1.1 | 2.9 | 351.6 | 78.6 |
| Download, round trips per file | 4.1 | 2.5 | — | 0.7 |
| Download vs `scp`, same round | 112% | 116% | 178% | 552% |

- At 100 ms the queue is 5.6 times faster up and 4.5 times faster down, and beats `scp` and `sftp` in both directions. It is still slower than the SFTP library with 16 files in flight (20 s and 27 s in the same round), which is what a higher concurrency setting buys.
- On loopback both directions stay within the 10 s target, also under the heavy load of the after round. There the server, not round trips, set the pace: each request took 3 to 5 ms against a 1.2 ms `stat`, and the library with one file at a time took about as long as the queue (3.7 s up, 3.4 s down).
- The 32 MiB file copies as one file, as before. Its plain numbers fell with the load in the after round as much as the bare library's (26 MiB/s against 125 MiB/s before); at 100 ms it measured 3.6 MiB/s, as in #244.
- The write's reply still arrives before the close is sent: `russh-sftp` waits for every write before closing a file.

### Large files

Every `SftpFs` session (`SftpFs::session_config`) keeps 128 write requests in flight per upload instead of `russh-sftp`'s 16. Writes stay at 32 KiB, the size every SFTP server accepts, so about 4 MiB is in flight: more than the 2 MiB channel window of an OpenSSH server, which then sets the pace. Reads, the SSH window and the copy loop are unchanged.

Measured with one round of `pnpm performance:transfers both 1 --large-only` each, on the Apple M2, one directly after the other at a load average of 5 to 12. Before is `ae0f9fc`, after is `d307181`. The plain link's SFTP `stat` round trip was 0.6 ms before and 0.3 ms after; the 100 ms link's was 105.2 ms and 108.0 ms.

| 32 MiB, TransferQueue | Plain before | Plain after | 100 ms before | 100 ms after |
| --- | --- | --- | --- | --- |
| Upload, MiB/s | 91.3 | 143.9 | 3.6 | 9.4 |
| Upload vs `scp`, same round | 250% | 276% | 39% | 104% |
| Download, MiB/s | 84.9 | 119.5 | 7.8 | 6.8 |
| Download vs `scp`, same round | 213% | 227% | 83% | 77% |

- The 100 ms upload now runs at the speed of OpenSSH's `sftp` (11.0 MiB/s) and of SSH Astra's bare SSH channel (11.6 MiB/s) in the same round, the ceiling of that link. The SFTP library with the app's settings rose from 4.2 to 10.8 MiB/s.
- Downloads took the same code path in both rounds. Their 100 ms speed follows the 2 MiB receive window each Connection offers the server: the bare SSH channel with that window ran at 80% and 54% of `scp` in the two rounds, and with a 16 MiB window at 175% and 181%. Across the #244 round and these two, TransferQueue downloads at 100 ms measured 77% to 97% of `scp`. A larger window would raise them, but it is a Connection setting that also lets the server send more Terminal output ahead of the Terminal's output backpressure, so it is left for a separate change.
- Write buffers exist only while a file uploads, at most about 4 MiB per running upload (the default concurrency of 3 gives 12 MiB). An open SFTP file also reserves room for 128 pending replies, a few KiB. Nothing is held while idle, so the idle memory in [Results](#results) is unchanged.
- The change stays outside `russh-sftp`: it uses the library's `Config.max_concurrent_writes`. Sending close before the last write's reply would still need a change inside the library.

### Packed folders

A folder transfer of at least 32 files moves as one GNU `tar` stream over an exec channel when the server has GNU `tar` and allows commands, and the **Pack folders with many files** setting is on (the default). Before the stream starts, the queue asks whether the server can (one command per SFTP session), lists the destination folders that already exist, and asks every conflict. Only new files and folders go into the archive; files to overwrite then copy file by file. A download checks every entry before writing it and publishes each file through a staging name. An upload is extracted into a private folder on the server and moved into place. If anything fails, the remaining files copy file by file.

Measured with one round of `pnpm performance:transfers both 1 --queue-only` each, on the Apple M2, one directly after the other. Before is `6cd9d08`, after is `d1372b3`, which also runs the small folder with packing off in the same round. The load average was 13 to 29 before and 5 to 40 after. The plain link's SFTP `stat` round trip was 0.7 ms in both rounds; the 100 ms link's was 102.0 ms before and 107.2 ms after.

| 1,000 × 1 KiB, seconds | Plain before | Plain after, file by file | Plain after, packed | 100 ms before | 100 ms after, file by file | 100 ms after, packed |
| --- | --- | --- | --- | --- | --- | --- |
| Upload | 1.6 | 1.1 | 0.13 | 140.9 | 144.3 | 0.9 |
| Download | 1.0 | 0.8 | 0.37 | 71.6 | 73.3 | 2.3 |
| OpenSSH `tar` through `ssh`, upload / download | 0.3 / 0.4 | 0.1 / 0.2 | | 1.2 / 0.8 | 1.1 / 1.0 | |

- At 100 ms the packed upload is 160 times faster than file by file and as fast as OpenSSH's `tar` through `ssh`; the packed download is 32 times faster. The download pays about four more round trips than the bare `tar` pipe: the capability check, resolving the source folder, listing the destination and starting the command.
- On loopback packing is 8 times faster up and 2 times faster down than file by file in the same round. Both paths stay well within the 10 s target.
- The 32 MiB file is one file and copies as before (9.8 MiB/s up and 7.6 MiB/s down at 100 ms after, 10.2 and 7.5 before).
- The stream holds at most 256 KiB of the server's output waiting for the copy loop and one 256 KiB copy chunk, only while a folder transfers. Idle memory is unchanged.
