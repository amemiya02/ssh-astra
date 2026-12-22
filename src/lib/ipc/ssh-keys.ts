import { invoke } from "@tauri-apps/api/core";
import { connectPromptChannel, type CommandError, type ConnectPrompt, type PromptAnswer } from "./connect";
import type { Host, HostId } from "./hosts";

export type SshKeyKind = "ed25519" | "rsa4096";

/** A private key file in this computer's `~/.ssh`. */
export interface LocalSshKey {
  /** File name in the folder, e.g. "id_ed25519". Identifies the key in commands. */
  name: string;
  /** What a Host's key file field takes: "~/.ssh/<name>". */
  path: string;
  /** e.g. "ssh-ed25519"; null when it cannot be read without the passphrase and there is no .pub. */
  algorithm: string | null;
  /** "SHA256:..." */
  fingerprint: string | null;
  comment: string;
  encrypted: boolean;
  /** One authorized_keys line; null when unknown (then the key cannot be installed). */
  publicKey: string | null;
}

export interface SshKeyFolder {
  /** Absolute path of ~/.ssh, for display. */
  dir: string;
  /** "<user>@<computer>", the default comment. */
  suggestedComment: string;
  /** Sorted by name. */
  keys: LocalSshKey[];
}

export interface SshKeyRequest {
  name: string;
  kind: SshKeyKind;
  comment: string;
  passphrase: string | null;
}

export interface KeySetupOutcome {
  installed: "added" | "alreadyPresent";
  /**
   * `acceptedWithMore`: the key was accepted and the server wants another factor too (e.g. a code).
   * `unchecked`: the check itself could not finish (network, cancelled question); see `error`.
   */
  signIn: "accepted" | "acceptedWithMore" | "refused" | "unchecked";
  /** What stopped the check, only when `signIn` is `unchecked`. */
  error: CommandError | null;
  /** The saved Host, only when `signIn` is `accepted` or `acceptedWithMore`. */
  host: Host | null;
}

/** The SSH keys in `~/.ssh`; a missing folder has none. */
export function listSshKeys(): Promise<SshKeyFolder> {
  return invoke("ssh_keys_list");
}

const createdListeners = new Set<() => void>();

/** Hears of every key created in this Window, so an open list shows it. Returns how to stop. */
export function onSshKeyCreated(listener: () => void): () => void {
  createdListeners.add(listener);
  return () => void createdListeners.delete(listener);
}

/** Creates a key pair in `~/.ssh`, never replacing a file (`keyExists`). */
export async function createSshKey(request: SshKeyRequest): Promise<LocalSshKey> {
  const key = await invoke<LocalSshKey>("ssh_key_create", { request });
  for (const listener of createdListeners) listener();
  return key;
}

export function revealSshKeys(): Promise<void> {
  return invoke("ssh_keys_reveal");
}

/**
 * Key sign-in setup: connects to the Host (`ask` answers its questions), adds the key's public half
 * to the login user's `authorized_keys`, checks that the server accepts that key alone, and only
 * then saves the Host with it.
 */
export function setUpKeySignIn(
  hostId: HostId,
  keyName: string,
  ask: (prompt: ConnectPrompt) => Promise<PromptAnswer>,
): Promise<KeySetupOutcome> {
  return invoke("host_key_setup", { hostId, keyName, onPrompt: connectPromptChannel(ask) });
}
