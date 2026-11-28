/**
 * Transfer speed: SSH Astra's transfer layers against OpenSSH on the same
 * links. Prints JSON lines on stdout and a Markdown summary on stderr.
 *
 *   pnpm performance:transfers [both|plain|100ms] [rounds] [--large-only] [--queue-only]
 *
 * Each round runs every measurement once; the summary shows medians.
 * `--large-only` leaves out the 1,000 small files, for quick repeated runs.
 * `--queue-only` measures only TransferQueue and, as the lower bound for the
 * small files, OpenSSH's `tar` through `ssh`.
 */
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const largeOnly = process.argv.includes("--large-only");
const queueOnly = process.argv.includes("--queue-only");
const [which = "both", roundsArg = "1"] = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
const rounds = Number(roundsArg);
if (!["both", "plain", "100ms"].includes(which) || !(rounds >= 1)) {
  throw new Error("usage: performance-transfers [both|plain|100ms] [rounds] [--large-only] [--queue-only]");
}
let round = 0;

const root = fileURLToPath(new URL("../", import.meta.url));
const sshd = join(root, "src-tauri/crates/sshastra-core/tests/sshd");
const composeFile = join(sshd, "docker-compose.yml");
const project = `sshastra-perf-${randomBytes(5).toString("hex")}`;
const env = { ...process.env, SSHASTRA_IT_PROJECT: project };
env.CARGO_TARGET_DIR ??= join(root, "src-tauri", "target", "performance-core");
if (largeOnly) env.SSHASTRA_PERF_LARGE_ONLY = "1";

const LARGE_BYTES = 32 * 1024 * 1024;
const SMALL_BYTES = 1024;
const SMALL_FILES = 1000;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: ["ignore", process.stderr, "inherit"], ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} exited (${result.signal ?? result.status})`);
  return result;
}
const output = (command, args) => execFileSync(command, args, { cwd: root, env, encoding: "utf8" }).trim();

const compose = ["compose", "--file", composeFile, "--project-name", project, "--profile", "performance"];
const shellPort = (service) => {
  const port = output("docker", [...compose, "port", service, "22"]).match(/^127\.0\.0\.1:(\d+)$/)?.[1];
  if (!port) throw new Error(`Compose did not publish ${service} on a loopback port`);
  return port;
};

const results = [];
function emit(record) {
  if (round) record.round = round;
  record.load ??= loadavg()[0];
  results.push(record);
  console.log(JSON.stringify(record));
}

emit({
  measurement: "sshastra-transfers",
  date: new Date().toISOString(),
  revision: output("git", ["rev-parse", "HEAD"]),
  dirty: Boolean(output("git", ["status", "--porcelain"])),
  platform: `${process.platform} ${process.arch}`,
  dockerServerVersion: output("docker", ["info", "--format", "{{.ServerVersion}}"]),
  opensshVersion: spawnSync("ssh", ["-V"], { encoding: "utf8" }).stderr.trim(),
});

const cargo = ["--locked", "--manifest-path", "src-tauri/Cargo.toml", "--release", "-p", "sshastra-core", "--example", "performance"];
run("cargo", ["build", ...cargo]);

/** Runs the core example and records its JSON lines as they arrive. */
function example(phase, plain, delayed) {
  return new Promise((resolve, reject) => {
    const child = spawn("cargo", ["run", "--quiet", ...cargo, "--", phase, plain, delayed], {
      cwd: root, env, stdio: ["ignore", "pipe", "inherit"],
    });
    let rest = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop();
      for (const line of lines) if (line.trim()) emit(JSON.parse(line));
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => (code === 0 ? resolve() : reject(new Error(`performance ${phase} exited (${signal ?? code})`))));
  });
}

const scratch = mkdtempSync(join(tmpdir(), "sshastra-transfers-"));
// Unix socket paths are short (104 bytes on macOS); the OS temp dir can be long.
const sockets = mkdtempSync("/tmp/sshastra-mux-");
const source = join(scratch, "source");
const fixtures = { large: Buffer.alloc(0), small: [] };
function makeFixtures() {
  mkdirSync(join(source, "small"), { recursive: true });
  fixtures.large = randomBytes(LARGE_BYTES);
  writeFileSync(join(source, "large.bin"), fixtures.large);
  for (let i = 0; i < SMALL_FILES; i++) {
    const data = Buffer.alloc(SMALL_BYTES, i & 0xff);
    fixtures.small.push(data);
    writeFileSync(join(source, "small", `${String(i).padStart(4, "0")}.bin`), data);
  }
}

function verifyDownload(kind, path) {
  if (kind === "large") {
    if (!readFileSync(path).equals(fixtures.large)) throw new Error(`${path} differs from the source`);
    return;
  }
  fixtures.small.forEach((data, i) => {
    const file = join(path, `${String(i).padStart(4, "0")}.bin`);
    if (!readFileSync(file).equals(data)) throw new Error(`${file} differs from the source`);
  });
}

/** OpenSSH on one link: every command shares a multiplexed Connection, so
 * no run pays for the handshake, as with the app's shared Connection. */
function openssh(link, port) {
  rmSync(join(scratch, `openssh-${link}`), { recursive: true, force: true });
  const key = join(scratch, "id_ed25519");
  copyFileSync(join(sshd, "keys", "id_ed25519"), key);
  chmodSync(key, 0o600);
  const knownHosts = join(scratch, "known_hosts");
  writeFileSync(knownHosts, `[127.0.0.1]:${port} ${readFileSync(join(sshd, "ssh_host_ed25519_key.pub"), "utf8")}`);
  const remote = `/home/tester/openssh-${randomBytes(6).toString("hex")}`;
  const local = join(scratch, `openssh-${link}`);
  mkdirSync(local);

  const options = (socket) => [
    "-F", "/dev/null", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", `IdentityFile=${key}`,
    "-o", "IdentityAgent=none", "-o", `UserKnownHostsFile=${knownHosts}`, "-o", "StrictHostKeyChecking=yes",
    "-o", "Compression=no", "-o", `ControlPath=${socket}`,
  ];
  const target = "tester@127.0.0.1";
  const masters = {};
  for (const cipher of ["chacha20-poly1305@openssh.com", "aes256-gcm@openssh.com"]) {
    const socket = join(sockets, `${link}-${cipher.slice(0, 5)}`);
    run("ssh", [...options(socket), "-o", "ControlMaster=yes", "-o", "ControlPersist=yes", "-f", "-N", "-c", cipher, "-p", port, target]);
    masters[cipher] = socket;
  }
  const ssh = (socket, ...args) => ["ssh", [...options(socket), "-o", "ControlMaster=no", "-p", port, target, ...args]];
  const chacha = masters["chacha20-poly1305@openssh.com"];
  const copyOptions = [...options(chacha), "-o", "ControlMaster=no", "-P", port];

  run(...ssh(chacha, `mkdir ${remote}`));

  function time(tool, kind, direction, [command, args], stdio, check) {
    eprint(`Measuring ${link} ${tool} ${direction} ${kind} …`);
    const start = performance.now();
    run(command, args, stdio ? { stdio } : {});
    const seconds = (performance.now() - start) / 1000;
    for (const fd of stdio ?? []) if (typeof fd === "number") closeSync(fd);
    check?.();
    const files = kind === "large" ? 1 : SMALL_FILES;
    const bytes = kind === "large" ? LARGE_BYTES : SMALL_FILES * SMALL_BYTES;
    emit({ openssh: tool, link, direction, files, bytes, seconds, mib_per_second: bytes / 1048576 / seconds });
  }

  for (const [cipher, socket] of queueOnly ? [] : Object.entries(masters)) {
    const tool = `ssh channel, ${cipher.split("@")[0]}`;
    time(tool, "large", "upload", ssh(socket, "cat > /dev/null"), [openSync(join(source, "large.bin"), "r"), process.stderr, "inherit"]);
    time(tool, "large", "download", ssh(socket, `head -c ${LARGE_BYTES} /dev/zero`), ["ignore", openSync("/dev/null", "w"), "inherit"]);
  }

  for (const [tool, flags] of queueOnly ? [] : [["scp", []], ["scp -O", ["-O"]]]) {
    const name = flags.length ? "scp-legacy" : "scp";
    time(tool, "large", "upload", ["scp", [...copyOptions, ...flags, join(source, "large.bin"), `${target}:${remote}/${name}-large.bin`]]);
    time(tool, "large", "download", ["scp", [...copyOptions, ...flags, `${target}:${remote}/${name}-large.bin`, join(local, `${name}-large.bin`)]],
      undefined, () => verifyDownload("large", join(local, `${name}-large.bin`)));
    if (largeOnly) continue;
    time(tool, "small", "upload", ["scp", [...copyOptions, ...flags, "-r", join(source, "small"), `${target}:${remote}/${name}-small`]]);
    time(tool, "small", "download", ["scp", [...copyOptions, ...flags, "-r", `${target}:${remote}/${name}-small`, join(local, `${name}-small`)]],
      undefined, () => verifyDownload("small", join(local, `${name}-small`)));
  }

  const sftp = (kind, direction, command) => {
    const batch = join(scratch, `batch-${link}-${kind}-${direction}`);
    writeFileSync(batch, `${command}\n`);
    return ["sftp", [...copyOptions, "-b", batch, target]];
  };
  if (!queueOnly) {
    time("sftp", "large", "upload", sftp("large", "upload", `put ${join(source, "large.bin")} ${remote}/sftp-large.bin`));
    time("sftp", "large", "download", sftp("large", "download", `get ${remote}/sftp-large.bin ${join(local, "sftp-large.bin")}`),
      undefined, () => verifyDownload("large", join(local, "sftp-large.bin")));
  }
  if (!largeOnly) {
    if (!queueOnly) {
      time("sftp", "small", "upload", sftp("small", "upload", `put -r ${join(source, "small")} ${remote}/sftp-small`));
      time("sftp", "small", "download", sftp("small", "download", `get -r ${remote}/sftp-small ${join(local, "sftp-small")}`),
        undefined, () => verifyDownload("small", join(local, "sftp-small")));
    }

    // One archive stream per folder: the lower bound for a packed transfer.
    mkdirSync(join(local, "tar"));
    const [sshCommand, sshArgs] = ssh(chacha, `mkdir ${remote}/tar && tar -C ${remote}/tar -xf -`);
    // Leave out macOS extended attributes, which GNU tar on the server warns about.
    const portable = process.platform === "darwin" ? "--no-xattrs --no-mac-metadata " : "";
    const quote = (word) => `'${word.replace(/'/g, `'\\''`)}'`;
    const shellLine = (args) => args.map(quote).join(" ");
    time("tar over ssh", "small", "upload", ["sh", ["-c", `tar ${portable}-C ${quote(source)} -cf - small | ${sshCommand} ${shellLine(sshArgs)}`]]);
    const [, getArgs] = ssh(chacha, `tar -C ${remote}/tar -cf - small`);
    time("tar over ssh", "small", "download", ["sh", ["-c", `${sshCommand} ${shellLine(getArgs)} | tar -C ${quote(join(local, "tar"))} -xf -`]],
      undefined, () => verifyDownload("small", join(local, "tar", "small")));
  }

  for (const socket of Object.values(masters)) {
    spawnSync("ssh", [...options(socket), "-O", "exit", "-p", port, target], { stdio: "ignore" });
  }
}

function eprint(message) {
  process.stderr.write(`${message}\n`);
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** One row per client and workload, medians over rounds, for docs/baseline.md.
 * Small-file cells also give the time per file in round trips (the median
 * SFTP `stat` time SSH Astra saw on that link). */
function summary() {
  const name = (r) => r.transfer ? `SSH Astra TransferQueue${r.packed ? ", packed" : ""}` : r.layer ? `SSH Astra ${r.layer}` : r.openssh ? `OpenSSH ${r.openssh}` : null;
  const rows = new Map();
  const rtts = new Map();
  for (const r of results) if (r.rtt_ms != null) rtts.set(r.link, [...(rtts.get(r.link) ?? []), r.rtt_ms]);
  const links = [...rtts.keys()];
  for (const r of results) {
    const label = name(r);
    if (!label) continue;
    const workload = `${r.direction} ${r.files === 1 ? "32 MiB" : `${r.files.toLocaleString("en")} × 1 KiB`}`;
    const key = `${workload} | ${label}`;
    if (!rows.has(key)) rows.set(key, { workload, label, runs: {} });
    (rows.get(key).runs[r.link] ??= []).push(r);
  }
  const cell = (runs, link) => {
    if (!runs) return "";
    const seconds = median(runs.map((r) => r.seconds));
    const { files, bytes } = runs[0];
    const cpu = runs.every((r) => r.cpu_share != null) ? `, ${Math.round(median(runs.map((r) => r.cpu_share)) * 100)}% CPU` : "";
    if (files === 1) return `${seconds.toFixed(2)} s, ${(bytes / 1048576 / seconds).toFixed(1)} MiB/s${cpu}`;
    const perFile = (seconds * 1000) / files;
    const trips = rtts.has(link) ? `, ${(perFile / median(rtts.get(link))).toFixed(1)} RTT/file` : "";
    return `${seconds.toFixed(1)} s, ${perFile.toFixed(1)} ms/file${trips}${cpu}`;
  };
  const order = ["upload 32 MiB", "download 32 MiB", "upload 1,000 × 1 KiB", "download 1,000 × 1 KiB"];
  const lines = [
    `Median SFTP stat round trip: ${links.map((l) => `${l} ${median(rtts.get(l)).toFixed(1)} ms`).join(", ")}. Rounds: ${rounds}.`,
    "",
    `| Workload | Client | ${links.join(" | ")} |`,
    `| --- | --- |${links.map(() => " --- |").join("")}`,
  ];
  for (const row of [...rows.values()].sort((a, b) => order.indexOf(a.workload) - order.indexOf(b.workload))) {
    lines.push(`| ${row.workload} | ${row.label} | ${links.map((l) => cell(row.runs[l], l)).join(" | ")} |`);
  }

  // The speed of each client relative to scp in the same round, so load
  // that changes between rounds cancels out.
  const ratio = (label, workload, link) => {
    const scp = rows.get(`${workload} | OpenSSH scp`)?.runs[link] ?? [];
    const runs = rows.get(`${workload} | ${label}`)?.runs[link] ?? [];
    const ratios = runs.flatMap((r) => {
      const reference = scp.find((s) => s.round === r.round);
      return reference ? [reference.seconds / r.seconds] : [];
    });
    return ratios.length ? `${Math.round(median(ratios) * 100)}%` : "";
  };
  if (![...rows.values()].some((row) => row.label === "OpenSSH scp")) return lines.join("\n");
  lines.push("", `Speed relative to OpenSSH scp in the same round (median over rounds):`, "");
  lines.push(`| Workload | Client | ${links.join(" | ")} |`, `| --- | --- |${links.map(() => " --- |").join("")}`);
  for (const row of [...rows.values()].sort((a, b) => order.indexOf(a.workload) - order.indexOf(b.workload))) {
    if (row.label === "OpenSSH scp") continue;
    lines.push(`| ${row.workload} | ${row.label} | ${links.map((l) => ratio(row.label, row.workload, l)).join(" | ")} |`);
  }
  return lines.join("\n");
}

try {
  makeFixtures();
  const services = which === "both" ? ["ssh", "delayed"] : which === "plain" ? ["ssh"] : ["delayed"];
  run("docker", [...compose, "up", "--detach", "--build", "--wait", "--quiet-pull", ...services]);
  const plain = services.includes("ssh") ? shellPort("ssh") : "-";
  const delayed = services.includes("delayed") ? shellPort("delayed") : "-";
  if (delayed !== "-") {
    emit({ link: "100ms", qdisc: output("docker", [...compose, "exec", "-T", "delayed", "tc", "qdisc", "show", "dev", "eth0"]) });
  }
  // Every client runs on one link before the next link, so a round's
  // numbers for that link share the machine's load at the time.
  for (round = 1; round <= rounds; round++) {
    for (const [link, port] of [["plain", plain], ["100ms", delayed]]) {
      if (port === "-") continue;
      const ports = link === "plain" ? [port, "-"] : ["-", port];
      await example("transfer", ...ports);
      if (!queueOnly) await example("layers", ...ports);
      openssh(link, port);
    }
  }
  eprint(`\n${summary()}\n`);
} finally {
  // Remove only this project's own image: shared base images may be in use
  // by other Compose projects.
  const quiet = { cwd: root, env, stdio: ["ignore", process.stderr, "inherit"] };
  spawnSync("docker", [...compose, "down"], quiet);
  spawnSync("docker", ["image", "rm", `${project}-sshd`], quiet);
  rmSync(scratch, { recursive: true, force: true });
  rmSync(sockets, { recursive: true, force: true });
}
