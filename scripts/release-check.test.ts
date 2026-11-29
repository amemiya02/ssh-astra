import { describe, expect, it } from "vitest";
import { executableHelperProblems, helperDistProblems, releaseProblems, signatureVersionProblem, type ReleaseFiles } from "./release-check";

const files = (version: string, pubkey = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk="): ReleaseFiles => ({
  packageJson: JSON.stringify({ name: "sshastra", version }),
  tauriConf: JSON.stringify({ version, plugins: { updater: { pubkey, requireSignedVersion: true, endpoints: [] } } }),
  cargoToml: `[workspace]\nmembers = ["."]\n\n[workspace.package]\nversion = "${version}"\nedition = "2021"\n\n[package]\nname = "sshastra"\nversion.workspace = true\n`,
  cargoLock: `[[package]]\nname = "serde"\nversion = "1.0.0"\n\n[[package]]\nname = "sshastra"\nversion = "${version}"\n\n[[package]]\nname = "sshastra-core"\nversion = "${version}"\n`,
});

describe("release check", () => {
  it("passes when the tag matches every version and the public key is set", () => {
    expect(releaseProblems("v0.2.0", files("0.2.0"))).toEqual([]);
  });

  it("refuses a tag that is not v followed by a version", () => {
    expect(releaseProblems("0.2.0", files("0.2.0"))).toEqual([
      'The tag "0.2.0" is not a release tag like v1.2.3 or v1.2.3-beta.1.',
    ]);
  });

  it("names each file whose version differs from the tag", () => {
    const stale = files("0.1.0");
    expect(releaseProblems("v0.2.0", { ...files("0.2.0"), packageJson: stale.packageJson, cargoLock: stale.cargoLock })).toEqual([
      "package.json has version 0.1.0, but the tag is v0.2.0.",
      "src-tauri/Cargo.lock has sshastra 0.1.0, but the tag is v0.2.0 (run cargo build to update it).",
    ]);
    expect(releaseProblems("v0.2.0", { ...files("0.2.0"), tauriConf: stale.tauriConf, cargoToml: stale.cargoToml })).toEqual([
      "src-tauri/tauri.conf.json has version 0.1.0, but the tag is v0.2.0.",
      "src-tauri/Cargo.toml has version 0.1.0, but the tag is v0.2.0.",
    ]);
  });

  it("accepts a pre-release tag", () => {
    expect(releaseProblems("v0.2.0-beta.1", files("0.2.0-beta.1"))).toEqual([]);
  });

  it("refuses to release with the placeholder updater public key", () => {
    expect(releaseProblems("v0.1.0", files("0.1.0", "REPLACE_WITH_UPDATER_PUBLIC_KEY"))).toEqual([
      "src-tauri/tauri.conf.json still has no updater public key (plugins.updater.pubkey). Put the public key from `pnpm tauri signer generate` there.",
    ]);
    expect(releaseProblems("v0.1.0", files("0.1.0", ""))).toHaveLength(1);
  });

  it.each([undefined, false])("refuses to release when requireSignedVersion is %s", (requireSignedVersion) => {
    const release = files("0.2.0");
    const config = JSON.parse(release.tauriConf);
    config.plugins.updater.requireSignedVersion = requireSignedVersion;
    release.tauriConf = JSON.stringify(config);

    expect(releaseProblems("v0.2.0", release)).toEqual([
      "src-tauri/tauri.conf.json must set plugins.updater.requireSignedVersion to true.",
    ]);
  });
});

describe("updater signature version", () => {
  function signature(trustedFields: string) {
    return Buffer.from(
      `untrusted comment: minisign signature\nartifact-signature\ntrusted comment: ${trustedFields}\ncomment-signature\n`,
    ).toString("base64");
  }

  it("accepts the tag version in the trusted comment", () => {
    expect(signatureVersionProblem("app.sig", signature("timestamp:1\tfile:app\tversion:0.2.0"), "0.2.0"))
      .toBeUndefined();
  });

  it("reports a different signed version", () => {
    expect(signatureVersionProblem("app.sig", signature("timestamp:1\tfile:app\tversion:0.1.0"), "0.2.0"))
      .toBe("app.sig is signed for version 0.1.0, but the release version is 0.2.0.");
  });

  it("requires a version field even when the filename contains a version", () => {
    expect(signatureVersionProblem("app.sig", signature("timestamp:1\tfile:app version:0.2.0"), "0.2.0"))
      .toBe("app.sig has no version in its trusted comment.");
  });
});

describe("Durable Terminal helpers", () => {
  // Known SHA-256 values of "abc" and "hello".
  const x86 = Buffer.from("abc");
  const arm = Buffer.from("hello");
  const x86Sum = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  const armSum = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
  const sums = `${x86Sum}  sshastra-terminal-x86_64\n${armSum}  sshastra-terminal-aarch64\n`;

  it("accepts both helpers whose hashes match SHA256SUMS", () => {
    expect(helperDistProblems({ sums, files: { x86_64: x86, aarch64: arm } })).toEqual([]);
  });

  it("refuses a build without SHA256SUMS", () => {
    expect(helperDistProblems({ files: { x86_64: x86, aarch64: arm } })).toEqual([
      "The Durable Terminal helpers have no SHA256SUMS (run pnpm helper:build).",
    ]);
  });

  it("names a missing helper and a missing or different hash", () => {
    expect(helperDistProblems({ sums: `${x86Sum}  sshastra-terminal-x86_64\n`, files: { x86_64: x86 } })).toEqual([
      "The Durable Terminal helper for aarch64 was not built.",
      "SHA256SUMS has no hash for the aarch64 helper.",
    ]);
    expect(helperDistProblems({ sums, files: { x86_64: arm, aarch64: arm } })).toEqual([
      `The x86_64 helper has SHA-256 ${armSum}, but SHA256SUMS says ${x86Sum}.`,
    ]);
  });

  const hash = (hex: string) => Buffer.from(hex, "hex");
  const helpers = { x86_64: x86, aarch64: arm };

  it("accepts an executable that carries both helpers and their hashes", () => {
    const app = Buffer.concat([Buffer.from("code"), arm, hash(armSum), Buffer.from("data"), x86, hash(x86Sum)]);
    expect(executableHelperProblems("sshastra", app, helpers)).toEqual([]);
  });

  it("names each helper or hash an executable lacks", () => {
    const app = Buffer.concat([Buffer.from("code"), x86, hash(armSum)]);
    expect(executableHelperProblems("sshastra.exe", app, helpers)).toEqual([
      `sshastra.exe does not carry the x86_64 helper's hash ${x86Sum}.`,
      "sshastra.exe does not carry the aarch64 helper.",
    ]);
  });

  it("checks every architecture of a universal macOS executable", () => {
    const full = Buffer.concat([x86, hash(x86Sum), arm, hash(armSum)]);
    const partial = Buffer.concat([x86, hash(x86Sum)]);
    // fat_header and two fat_arch entries (big-endian): cputype, cpusubtype, offset, size, align.
    const header = Buffer.alloc(8 + 2 * 20);
    header.writeUInt32BE(0xcafebabe, 0);
    header.writeUInt32BE(2, 4);
    const first = header.length;
    const second = first + full.length;
    for (const [i, [cputype, offset, size]] of [
      [0x01000007, first, full.length],
      [0x0100000c, second, partial.length],
    ].entries()) {
      header.writeUInt32BE(cputype, 8 + i * 20);
      header.writeUInt32BE(offset, 8 + i * 20 + 8);
      header.writeUInt32BE(size, 8 + i * 20 + 12);
    }
    const app = Buffer.concat([header, full, partial]);
    expect(executableHelperProblems("sshastra", app, helpers)).toEqual([
      "sshastra (arm64) does not carry the aarch64 helper.",
      `sshastra (arm64) does not carry the aarch64 helper's hash ${armSum}.`,
    ]);
  });
});
