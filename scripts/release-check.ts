/**
 * Checks a release before and after it is built (`.github/workflows/release.yml`):
 *
 *   node scripts/release-check.ts v0.2.0
 *   node scripts/release-check.ts v0.2.0 path/to/signatures/*.sig
 *   node scripts/release-check.ts draft path/to/draft
 *   node scripts/release-check.ts helpers path/to/dist [path/to/app-executable ...]
 *
 * The tag must match the version in package.json, tauri.conf.json, Cargo.toml and Cargo.lock,
 * and tauri.conf.json must set the updater public key and require signed versions. Each supplied
 * signature must include the release version in its trusted comment. The `draft` form checks a
 * folder holding the draft release's `assets.json` (GitHub's list of its assets), `latest.json`
 * and signatures: every installer must be there and signed, and `latest.json` must give every
 * platform its own installer. The `helpers` form checks the Durable Terminal helpers
 * `pnpm helper:build` wrote (both architectures, each matching `SHA256SUMS`) and that every app
 * executable given (taken from an installer) carries both helpers and their hashes, in every
 * architecture slice. Prints all problems and exits 1 if there are any.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The placeholder `plugins.updater.pubkey` until the owner's key is put in. */
export const pubkeyPlaceholder = "REPLACE_WITH_UPDATER_PUBLIC_KEY";

/** The contents of the files holding a version. */
export interface ReleaseFiles {
  packageJson: string;
  tauriConf: string;
  cargoToml: string;
  cargoLock: string;
}

const semver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** `version = "x"` in the `[workspace.package]` table of Cargo.toml. */
function cargoWorkspaceVersion(toml: string): string | undefined {
  const table = toml.split(/^\[/m).find((part) => part.startsWith("workspace.package]"));
  return table?.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
}

/** The version of the `sshastra` package recorded in Cargo.lock. */
function lockedAppVersion(lock: string): string | undefined {
  return lock.match(/^name = "sshastra"\r?\nversion = "([^"]+)"/m)?.[1];
}

/** Everything wrong with releasing `tag` from these files; empty when it may go ahead. */
export function releaseProblems(tag: string, files: ReleaseFiles): string[] {
  const version = tag.startsWith("v") ? tag.slice(1) : "";
  if (!semver.test(version)) return [`The tag "${tag}" is not a release tag like v1.2.3 or v1.2.3-beta.1.`];

  const problems: string[] = [];
  const pkg = JSON.parse(files.packageJson) as { version?: string };
  const conf = JSON.parse(files.tauriConf) as {
    version?: string;
    plugins?: { updater?: { pubkey?: string; requireSignedVersion?: boolean } };
  };
  const found: [string, string | undefined][] = [
    ["package.json", pkg.version],
    ["src-tauri/tauri.conf.json", conf.version],
    ["src-tauri/Cargo.toml", cargoWorkspaceVersion(files.cargoToml)],
  ];
  for (const [file, value] of found) {
    if (value !== version) problems.push(`${file} has version ${value ?? "(none)"}, but the tag is ${tag}.`);
  }
  const locked = lockedAppVersion(files.cargoLock);
  if (locked !== version) {
    problems.push(
      `src-tauri/Cargo.lock has sshastra ${locked ?? "(none)"}, but the tag is ${tag} (run cargo build to update it).`,
    );
  }

  const pubkey = conf.plugins?.updater?.pubkey?.trim() ?? "";
  if (pubkey === "" || pubkey === pubkeyPlaceholder) {
    problems.push(
      "src-tauri/tauri.conf.json still has no updater public key (plugins.updater.pubkey). Put the public key from `pnpm tauri signer generate` there.",
    );
  }
  if (conf.plugins?.updater?.requireSignedVersion !== true) {
    problems.push("src-tauri/tauri.conf.json must set plugins.updater.requireSignedVersion to true.");
  }
  return problems;
}

/** Checks Tauri's base64-encoded minisign comment for the build's version field. */
export function signatureVersionProblem(name: string, signature: string, expectedVersion: string): string | undefined {
  const trustedComment = Buffer.from(signature.trim(), "base64").toString("utf8").split(/\r?\n/)[2];
  const commentPrefix = "trusted comment: ";
  const versionPrefix = "version:";
  const fields = trustedComment?.startsWith(commentPrefix)
    ? trustedComment.slice(commentPrefix.length).split("\t")
    : [];
  const version = fields.find((field) => field.startsWith(versionPrefix))?.slice(versionPrefix.length);
  if (!version) return `${name} has no version in its trusted comment.`;
  if (version !== expectedVersion) {
    return `${name} is signed for version ${version}, but the release version is ${expectedVersion}.`;
  }
}

/**
 * Every installer of a release, by the end of its asset name, and the `latest.json` platforms it
 * updates. An installed copy asks for `<os>-<arch>-<bundle>`, then `<os>-<arch>`, so a name or
 * platform that was published once must stay.
 */
const installers: { suffix: string; platforms: string[] }[] = [
  { suffix: "_x64_en-US.msi", platforms: ["windows-x86_64", "windows-x86_64-msi"] },
  { suffix: "_arm64_en-US.msi", platforms: ["windows-aarch64", "windows-aarch64-msi"] },
  {
    suffix: "_universal.app.tar.gz",
    platforms: ["darwin-x86_64", "darwin-x86_64-app", "darwin-aarch64", "darwin-aarch64-app"],
  },
  // Updates use the .app.tar.gz, so the disk image has no signature.
  { suffix: "_universal.dmg", platforms: [] },
  { suffix: "_amd64.AppImage", platforms: ["linux-x86_64", "linux-x86_64-appimage"] },
  { suffix: "_amd64.deb", platforms: ["linux-x86_64-deb"] },
  { suffix: "_aarch64.AppImage", platforms: ["linux-aarch64", "linux-aarch64-appimage"] },
  { suffix: "_arm64.deb", platforms: ["linux-aarch64-deb"] },
];

/** A draft release as GitHub serves it. */
export interface DraftRelease {
  assets: { name: string; url: string }[];
  /** The contents of the `.sig` assets, by asset name. */
  signatures: Record<string, string>;
  latest?: { platforms: Record<string, { signature: string; url: string }> };
}

/**
 * Everything wrong with a built draft: a missing installer or signature, and every platform
 * `latest.json` leaves out or gives another installer. The build jobs each add their platforms
 * to `latest.json`, and one that finishes at the same moment as another can undo its entries.
 */
export function draftProblems({ assets, signatures, latest }: DraftRelease): string[] {
  const problems: string[] = [];
  if (!latest) problems.push("The release has no latest.json.");
  for (const { suffix, platforms } of installers) {
    const installer = assets.find((asset) => asset.name.endsWith(suffix));
    if (!installer) {
      problems.push(`The release has no installer named *${suffix}.`);
      continue;
    }
    const signatureName = `${installer.name}.sig`;
    if (platforms.length > 0 && !assets.some((asset) => asset.name === signatureName)) {
      problems.push(`The release has no ${signatureName}.`);
      continue;
    }
    if (!latest) continue;
    for (const platform of platforms) {
      const entry = latest.platforms[platform];
      if (!entry) {
        problems.push(`latest.json has no entry for ${platform}.`);
        continue;
      }
      if (entry.url !== installer.url) {
        const other = assets.find((asset) => asset.url === entry.url)?.name ?? entry.url;
        problems.push(`latest.json points ${platform} to ${other}, not ${installer.name}.`);
      }
      if (entry.signature.trim() !== signatures[signatureName]?.trim()) {
        problems.push(`latest.json does not have ${signatureName} as the signature for ${platform}.`);
      }
    }
  }
  return problems;
}

/** `node scripts/release-check.ts draft <folder>`: reads what the workflow downloaded there. */
function checkDraft(folder = ""): string[] {
  if (folder === "") return ["Name the folder with the draft's files: release-check.ts draft <folder>."];
  const read = (name: string) => readFileSync(join(folder, name), "utf8");
  const files = readdirSync(folder);
  return draftProblems({
    assets: JSON.parse(read("assets.json")) as DraftRelease["assets"],
    signatures: Object.fromEntries(files.filter((name) => name.endsWith(".sig")).map((name) => [name, read(name)])),
    latest: files.includes("latest.json") ? (JSON.parse(read("latest.json")) as DraftRelease["latest"]) : undefined,
  });
}

/** The architectures the Durable Terminal helper is built for (ADR 0004). */
export const helperArches = ["x86_64", "aarch64"] as const;
export type HelperArch = (typeof helperArches)[number];

/** What `pnpm helper:build` left in the helper crate's `dist/`. */
export interface HelperDist {
  /** The text of `dist/SHA256SUMS`, if there is one. */
  sums?: string;
  files: Partial<Record<HelperArch, Uint8Array>>;
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Everything wrong with the built helpers: both must be there, each with the hash SHA256SUMS gives. */
export function helperDistProblems(dist: HelperDist): string[] {
  if (dist.sums === undefined) return ["The Durable Terminal helpers have no SHA256SUMS (run pnpm helper:build)."];
  const listed = new Map<string, string>();
  for (const line of dist.sums.split(/\r?\n/)) {
    const match = line.match(/^([0-9a-f]{64}) [ *]sshastra-terminal-(\S+)$/);
    if (match) listed.set(match[2], match[1]);
  }
  const problems: string[] = [];
  for (const arch of helperArches) {
    const file = dist.files[arch];
    const expected = listed.get(arch);
    if (!file) problems.push(`The Durable Terminal helper for ${arch} was not built.`);
    if (!expected) problems.push(`SHA256SUMS has no hash for the ${arch} helper.`);
    if (!file || !expected) continue;
    const actual = sha256(file);
    if (actual !== expected) problems.push(`The ${arch} helper has SHA-256 ${actual}, but SHA256SUMS says ${expected}.`);
  }
  return problems;
}

/** Mach-O CPU types of a universal executable's slices. */
const cpuNames: Record<number, string> = { 0x01000007: "x86_64", 0x0100000c: "arm64" };

/** The architecture slices of a universal (fat) macOS executable, or the whole file as one. */
function executableSlices(name: string, executable: Uint8Array): [string, Buffer][] {
  const bytes = Buffer.from(executable.buffer, executable.byteOffset, executable.byteLength);
  if (bytes.length < 8 || bytes.readUInt32BE(0) !== 0xcafebabe) return [[name, bytes]];
  const slices: [string, Buffer][] = [];
  for (let i = 0; i < bytes.readUInt32BE(4); i++) {
    const entry = 8 + i * 20;
    const cpu = bytes.readUInt32BE(entry);
    const offset = bytes.readUInt32BE(entry + 8);
    const size = bytes.readUInt32BE(entry + 12);
    slices.push([`${name} (${cpuNames[cpu] ?? `CPU ${cpu}`})`, bytes.subarray(offset, offset + size)]);
  }
  return slices;
}

/**
 * Everything missing from an app executable taken from an installer: every architecture it
 * holds must carry both helpers' bytes and the SHA-256 the core embeds beside each
 * (`crates/sshastra-core/build.rs`).
 */
export function executableHelperProblems(
  name: string,
  executable: Uint8Array,
  helpers: Record<HelperArch, Uint8Array>,
): string[] {
  const problems: string[] = [];
  for (const [slice, bytes] of executableSlices(name, executable)) {
    for (const arch of helperArches) {
      const hex = sha256(helpers[arch]);
      if (!bytes.includes(helpers[arch])) problems.push(`${slice} does not carry the ${arch} helper.`);
      if (!bytes.includes(Buffer.from(hex, "hex"))) problems.push(`${slice} does not carry the ${arch} helper's hash ${hex}.`);
    }
  }
  return problems;
}

/**
 * `node scripts/release-check.ts helpers <dist> [executable ...]`: checks the built helpers
 * and, for each executable given, that it carries them.
 */
function checkHelpers(dist = "", executables: string[]): string[] {
  if (dist === "") return ["Name the helpers' dist folder: release-check.ts helpers <dist> [executable ...]."];
  const read = (path: string) => (existsSync(path) ? readFileSync(path) : undefined);
  const sums = read(join(dist, "SHA256SUMS"));
  const x86_64 = read(join(dist, "sshastra-terminal-x86_64"));
  const aarch64 = read(join(dist, "sshastra-terminal-aarch64"));
  const problems = helperDistProblems({ sums: sums?.toString("utf8"), files: { x86_64, aarch64 } });
  if (problems.length > 0 || !x86_64 || !aarch64) return problems;
  for (const path of executables) {
    problems.push(...executableHelperProblems(path, readFileSync(path), { x86_64, aarch64 }));
  }
  return problems;
}

function report(problems: string[], success: string) {
  for (const problem of problems) console.error(`::error::${problem}`);
  if (problems.length > 0) process.exit(1);
  console.log(success);
}

function main(tag = "", signatures: string[]) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const read = (path: string) => readFileSync(root + path, "utf8");
  const problems = releaseProblems(tag, {
    packageJson: read("package.json"),
    tauriConf: read("src-tauri/tauri.conf.json"),
    cargoToml: read("src-tauri/Cargo.toml"),
    cargoLock: read("src-tauri/Cargo.lock"),
  });
  if (problems.length === 0) {
    for (const path of signatures) {
      const problem = signatureVersionProblem(path, readFileSync(path, "utf8"), tag.slice(1));
      if (problem) problems.push(problem);
    }
  }
  report(problems, `Release ${tag} checks out.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [first, ...rest] = process.argv.slice(2);
  if (first === "helpers") {
    const [dist, ...executables] = rest;
    report(checkHelpers(dist, executables), `The Durable Terminal helpers check out in ${executables.length} executable(s).`);
  } else if (first === "draft") report(checkDraft(rest[0]), "The draft release checks out.");
  else main(first, rest);
}
