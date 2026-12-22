import { describe, expect, it } from "vitest";
import {
  draftProblems,
  executableHelperProblems,
  helperDistProblems,
  releaseProblems,
  signatureVersionProblem,
  type DraftRelease,
  type ReleaseFiles,
} from "./release-check";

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

describe("draft release", () => {
  const url = (name: string) => `https://api.github.com/repos/amemiya02/ssh-astra/releases/assets/${name}`;
  const entry = (name: string) => ({ signature: `signature of ${name}`, url: url(name) });

  // The names and platforms v0.6.4 was published with. Installed copies ask for these: never change them.
  const msi = "SSH.Astra_0.6.4_x64_en-US.msi";
  const app = "SSH.Astra_0.6.4_universal.app.tar.gz";
  const appImage = "SSH.Astra_0.6.4_amd64.AppImage";
  const deb = "SSH.Astra_0.6.4_amd64.deb";
  const armMsi = "SSH.Astra_0.6.4_arm64_en-US.msi";
  const armAppImage = "SSH.Astra_0.6.4_aarch64.AppImage";
  const armDeb = "SSH.Astra_0.6.4_arm64.deb";

  function draft(): DraftRelease {
    const signed = [msi, app, appImage, deb, armMsi, armAppImage, armDeb];
    const names = [...signed, ...signed.map((name) => `${name}.sig`), "SSH.Astra_0.6.4_universal.dmg", "latest.json"];
    return {
      assets: names.map((name) => ({ name, url: url(name) })),
      signatures: Object.fromEntries(signed.map((name) => [`${name}.sig`, `signature of ${name}`])),
      latest: {
        platforms: {
          "windows-x86_64": entry(msi),
          "windows-x86_64-msi": entry(msi),
          "darwin-x86_64": entry(app),
          "darwin-x86_64-app": entry(app),
          "darwin-aarch64": entry(app),
          "darwin-aarch64-app": entry(app),
          "linux-x86_64": entry(appImage),
          "linux-x86_64-appimage": entry(appImage),
          "linux-x86_64-deb": entry(deb),
          "windows-aarch64": entry(armMsi),
          "windows-aarch64-msi": entry(armMsi),
          "linux-aarch64": entry(armAppImage),
          "linux-aarch64-appimage": entry(armAppImage),
          "linux-aarch64-deb": entry(armDeb),
        },
      },
    };
  }

  it("accepts a draft with every installer, each signed and in latest.json", () => {
    expect(draftProblems(draft())).toEqual([]);
  });

  it("names a missing installer or signature even when the other architecture has one", () => {
    const release = draft();
    const missing = ["SSH.Astra_0.6.4_universal.dmg", `${armDeb}.sig`];
    release.assets = release.assets.filter((asset) => !missing.includes(asset.name));
    expect(draftProblems(release)).toEqual([
      "The release has no installer named *_universal.dmg.",
      `The release has no ${armDeb}.sig.`,
    ]);
  });

  it.each(Object.keys(draft().latest!.platforms))("reports latest.json losing %s", (platform) => {
    const release = draft();
    delete release.latest!.platforms[platform];
    expect(draftProblems(release)).toEqual([`latest.json has no entry for ${platform}.`]);
  });

  it("refuses an entry that points to another architecture's installer", () => {
    const release = draft();
    release.latest!.platforms["windows-x86_64"] = entry(armMsi);
    expect(draftProblems(release)).toEqual([
      `latest.json points windows-x86_64 to ${armMsi}, not ${msi}.`,
      `latest.json does not have ${msi}.sig as the signature for windows-x86_64.`,
    ]);
  });

  it("refuses an entry left from a replaced asset", () => {
    const release = draft();
    release.latest!.platforms["linux-aarch64-deb"] = { signature: `signature of ${armDeb}`, url: url("deleted") };
    expect(draftProblems(release)).toEqual([
      `latest.json points linux-aarch64-deb to ${url("deleted")}, not ${armDeb}.`,
    ]);
  });

  it("refuses a draft without latest.json", () => {
    expect(draftProblems({ ...draft(), latest: undefined })).toEqual(["The release has no latest.json."]);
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
