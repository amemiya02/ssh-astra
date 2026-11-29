/**
 * Builds the Durable Terminal helper as static Linux executables (ADR 0004):
 * `pnpm helper:build [x86_64|aarch64 ...]` (both by default) writes
 * `src-tauri/crates/sshastra-terminal-helper/dist/sshastra-terminal-<arch>`,
 * and `dist/SHA256SUMS` (`sha256sum` format) for every helper in `dist/`,
 * which the release check holds the built app to.
 *
 * Linking uses `rust-lld` and the musl C runtime that ships with Rust's musl
 * targets, so no C cross-toolchain is needed on Linux or macOS. Each target
 * needs `rustup target add <arch>-unknown-linux-musl` once.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const crate = join(root, "src-tauri/crates/sshastra-terminal-helper");
const dist = join(crate, "dist");
const target = join(root, "src-tauri/target");

/** ELF `e_machine` for each architecture. */
const machines = { x86_64: 62, aarch64: 183 };

const arches = process.argv.slice(2);
for (const arch of arches) {
  if (!(arch in machines)) throw new Error(`Unknown architecture ${arch}; expected x86_64 or aarch64`);
}

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} exited (${result.signal ?? result.status})`);
}

/** A static executable for `arch`: an ELF with no program interpreter. */
function checkStatic(bytes, arch) {
  if (bytes.readUInt32BE(0) !== 0x7f454c46 || bytes[4] !== 2) throw new Error(`${arch}: not a 64-bit ELF file`);
  if (bytes.readUInt16LE(18) !== machines[arch]) throw new Error(`${arch}: built for another architecture`);
  const phoff = Number(bytes.readBigUInt64LE(32));
  const phentsize = bytes.readUInt16LE(54);
  const phnum = bytes.readUInt16LE(56);
  for (let i = 0; i < phnum; i++) {
    const PT_INTERP = 3;
    if (bytes.readUInt32LE(phoff + i * phentsize) === PT_INTERP) {
      throw new Error(`${arch}: dynamically linked (it names a program interpreter)`);
    }
  }
}

mkdirSync(dist, { recursive: true });
for (const arch of arches.length > 0 ? arches : Object.keys(machines)) {
  const triple = `${arch}-unknown-linux-musl`;
  const linker = `CARGO_TARGET_${triple.toUpperCase().replaceAll("-", "_")}_LINKER`;
  run(
    "cargo",
    ["build", "--locked", "--manifest-path", "src-tauri/Cargo.toml", "-p", "sshastra-terminal-helper", "--profile", "helper", "--target", triple],
    { ...process.env, [linker]: "rust-lld" },
  );
  const built = join(target, triple, "helper", "sshastra-terminal");
  const bytes = readFileSync(built);
  checkStatic(bytes, arch);
  const out = join(dist, `sshastra-terminal-${arch}`);
  copyFileSync(built, out);
  chmodSync(out, 0o755);
  console.log(`${out}: ${bytes.length} bytes`);
}

let sums = "";
for (const arch of Object.keys(machines)) {
  const name = `sshastra-terminal-${arch}`;
  if (!existsSync(join(dist, name))) continue;
  const sha256 = createHash("sha256").update(readFileSync(join(dist, name))).digest("hex");
  sums += `${sha256}  ${name}\n`;
}
writeFileSync(join(dist, "SHA256SUMS"), sums);
process.stdout.write(sums);
