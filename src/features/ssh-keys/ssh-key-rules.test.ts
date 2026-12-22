import { describe, expect, it } from "vitest";
import { freeKeyName, keyNameProblem, keyPassphraseProblem, preferredKey } from "./ssh-key-rules";

const named = (...names: string[]) => names.map((name) => ({ name }));

describe("key names", () => {
  it.each(["id_ed25519", "work", "a", "web-01.example", "x".repeat(64), "configs", "console", "com10", "id.pub.old"])(
    "takes %s",
    (name) => expect(keyNameProblem(name, [])).toBeNull(),
  );

  it.each([
    ["", "empty"],
    ["x".repeat(65), "tooLong"],
    ["my key", "characters"],
    ["../id_rsa", "characters"],
    ["a/b", "characters"],
    ["a\\b", "characters"],
    ["密钥", "characters"],
    [".hidden", "start"],
    ["-oProxyCommand", "start"],
    ["id_rsa.pub", "publicKey"],
    ["id_rsa.PUB", "publicKey"],
    ["id_rsa.", "endDot"],
    ["config", "openSsh"],
    ["Config", "openSsh"],
    ["known_hosts", "openSsh"],
    ["known_hosts.old", "openSsh"],
    ["authorized_keys", "openSsh"],
    ["environment", "openSsh"],
    ["rc", "openSsh"],
    ["nul", "windowsDevice"],
    ["CON", "windowsDevice"],
    ["com1.key", "windowsDevice"],
    ["LPT9", "windowsDevice"],
    ["com0", "windowsDevice"],
  ])("refuses %j as %s", (name, problem) => expect(keyNameProblem(name, [])).toBe(problem));

  it("refuses the name of a key already in the folder", () => {
    expect(keyNameProblem("work", named("id_rsa", "work"))).toBe("taken");
  });

  it("starts from OpenSSH's own name and numbers it while it is taken", () => {
    expect(freeKeyName("ed25519", [])).toBe("id_ed25519");
    expect(freeKeyName("rsa4096", named("id_ed25519"))).toBe("id_rsa");
    expect(freeKeyName("ed25519", named("id_ed25519"))).toBe("id_ed25519_2");
    expect(freeKeyName("ed25519", named("ID_ED25519", "id_ed25519_2", "id_ed25519_4"))).toBe("id_ed25519_3");
  });
});

describe("the key offered first", () => {
  const key = (name: string, algorithm: string | null, publicKey: string | null = `${algorithm} AAAA`) => ({ name, algorithm, publicKey });

  it("is an Ed25519 one, else the first usable one", () => {
    expect(preferredKey([key("a", "ssh-rsa"), key("b", "ssh-ed25519")])?.name).toBe("b");
    expect(preferredKey([key("a", "ssh-rsa"), key("b", "ecdsa-sha2-nistp256")])?.name).toBe("a");
  });

  it("is never one whose public half is unknown", () => {
    expect(preferredKey([key("a", "ssh-ed25519", null), key("b", "ssh-rsa")])?.name).toBe("b");
    expect(preferredKey([key("a", null, null)])).toBeUndefined();
    expect(preferredKey([])).toBeUndefined();
  });
});

it("checks a passphrase typed twice", () => {
  expect(keyPassphraseProblem("", "")).toBe("passphraseEmpty");
  expect(keyPassphraseProblem("one", "two")).toBe("passphraseMismatch");
  expect(keyPassphraseProblem("one", "one")).toBeNull();
});
