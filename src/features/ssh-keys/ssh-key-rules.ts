import type { LocalSshKey, SshKeyKind } from "@/lib/ipc/ssh-keys";

/** Files OpenSSH itself keeps in `~/.ssh`. */
const openSshFiles = new Set(["config", "known_hosts", "known_hosts.old", "authorized_keys", "environment", "rc"]);
/** Windows opens a device under these names, with any extension too. */
const windowsDevice = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

export type KeyNameProblem =
  | "empty"
  | "tooLong"
  | "characters"
  | "start"
  | "publicKey"
  | "endDot"
  | "openSsh"
  | "windowsDevice"
  | "taken";

/**
 * Why a new key cannot be called `name`, or null. The core applies the same rules to every name it
 * is sent and has the last word (`keyNameInvalid`, `keyExists`).
 */
export function keyNameProblem(name: string, keys: readonly Pick<LocalSshKey, "name">[]): KeyNameProblem | null {
  if (name === "") return "empty";
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return "characters";
  if (name.length > 64) return "tooLong";
  if (/^[.-]/.test(name)) return "start";
  if (/\.pub$/i.test(name)) return "publicKey";
  if (name.endsWith(".")) return "endDot";
  if (openSshFiles.has(name.toLowerCase())) return "openSsh";
  if (windowsDevice.test(name)) return "windowsDevice";
  if (keys.some((key) => key.name === name)) return "taken";
  return null;
}

/** OpenSSH's own name for a key of this kind, numbered while it is taken (`id_ed25519_2`). */
export function freeKeyName(kind: SshKeyKind, keys: readonly Pick<LocalSshKey, "name">[]): string {
  // Windows and macOS file names ignore case.
  const taken = new Set(keys.map((key) => key.name.toLowerCase()));
  const base = kind === "ed25519" ? "id_ed25519" : "id_rsa";
  let name = base;
  for (let number = 2; taken.has(name); number += 1) name = `${base}_${number}`;
  return name;
}

/** The key to offer first for a Host: an Ed25519 one, else any whose public half is known. */
export function preferredKey<K extends Pick<LocalSshKey, "algorithm" | "publicKey">>(keys: readonly K[]): K | undefined {
  const usable = keys.filter((key) => key.publicKey !== null);
  return usable.find((key) => key.algorithm === "ssh-ed25519") ?? usable[0];
}

/** What is wrong with a passphrase asked for and typed twice, or null. */
export function keyPassphraseProblem(passphrase: string, confirmation: string): "passphraseEmpty" | "passphraseMismatch" | null {
  if (passphrase === "") return "passphraseEmpty";
  return passphrase === confirmation ? null : "passphraseMismatch";
}
