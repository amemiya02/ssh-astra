import { Channel, invoke } from "@tauri-apps/api/core";
import type { SshLinkTarget } from "./launches";
import type { HostId } from "./hosts";
import { decodeTerminalMessage, type ConnectionState, type DurableTerminalAttach, type TerminalEvent, type TerminalMessage, type TerminalId, type TerminalSize, type TmuxSessionRef } from "./terminal";

/** A question the backend asks while connecting (`src-tauri/src/prompts.rs`). */
export type ConnectPrompt =
  | { type: "hostKey"; id: number; host: string; port: number; algorithm: string; fingerprint: string }
  /** `canSave`: offer "save" (the system keychain works). */
  | { type: "password"; id: number; host: string; user: string; retry: boolean; canSave: boolean; proxy?: boolean }
  | { type: "passphrase"; id: number; keyPath: string; retry: boolean; canSave: boolean }
  | {
      type: "keyboardInteractive";
      id: number;
      host: string;
      user: string;
      /** Both may be empty. */
      name: string;
      instructions: string;
      /**
       * Answer each, in order. `echo: false` means a secret. `kind` is what the core reads the
       * question as asking for (only `password` is ever answered with a saved password).
       */
      prompts: { text: string; echo: boolean; kind: "password" | "oneTimeCode" | "other" }[];
      /**
       * Handshake time left (ms) when the questions opened. The clock stands still while they
       * are open, so it does not count down; absent outside a handshake.
       */
      timeLeftMs?: number | null;
    }
  /**
   * The password `sudo` wants before Elevated file access starts, answered with a `password`
   * answer and never saved. `askedFor`: whose password (the user, or root under `targetpw`).
   */
  | { type: "sudoPassword"; id: number; host: string; user: string; askedFor: string; retry: boolean };

/**
 * Where a hop's address is resolved and its port reached from (`sshastra_core::ssh::ReachFrom`):
 * this computer, a Jump host's tunnel, the outbound proxy or the Host's ProxyCommand.
 */
export type ReachFrom =
  | { kind: "here" }
  | { kind: "jumpHost"; name: string }
  | { kind: "proxy" }
  | { kind: "proxyCommand" };

/** A step reported by `sshastra_core::ssh::ConnectProgress`. */
export interface ConnectProgress {
  hostId: HostId;
  hostName: string;
  jumpHost: boolean;
  /** `resolve` and `knock` run only where this computer dials the Host itself. */
  stage: "waiting" | "reused" | "resolve" | "knock" | "reach" | "hostKey" | "authenticate" | "shell";
  status: "running" | "succeeded" | "failed";
  elapsedMs: number;
  method: "none" | "agent" | "keyFile" | "password" | "keyboardInteractive" | null;
  /** Set for `resolve`, `knock` and `reach`. */
  from?: ReachFrom | null;
}

type PromptMessage = ConnectPrompt
  | { type: "progress"; progress: ConnectProgress }
  | { type: "reconnect"; state: ConnectionState };

interface ConnectUpdates {
  onProgress(progress: ConnectProgress): void;
  onReconnect(state: ConnectionState): void;
}

/**
 * `null` means the user cancelled, which cancels the connect. `save` keeps the
 * password or passphrase in the system keychain once it proves right.
 */
export type PromptAnswer =
  | { type: "hostKey"; decision: "saveAndTrust" | "trustForRun" | "reject" }
  | { type: "password"; password: string | null; save?: boolean }
  | { type: "passphrase"; passphrase: string | null; save?: boolean }
  | { type: "keyboardInteractive"; answers: string[] | null };

/** The error shape every command rejects with (`src-tauri/src/error.rs`). */
export interface CommandError {
  kind: string;
  message: string;
  details?: Record<string, string | number | boolean>;
}

export function readCommandError(error: unknown): CommandError {
  if (typeof error === "object" && error !== null && "kind" in error && "message" in error) {
    return error as CommandError;
  }
  const message = error instanceof Error ? error.message : String(error);
  return { kind: "unknown", message };
}

/** What "no answer" means for each prompt: refuse, so the connect never hangs. */
export function refusal(prompt: ConnectPrompt): PromptAnswer {
  switch (prompt.type) {
    case "hostKey":
      return { type: "hostKey", decision: "reject" };
    case "password":
    case "sudoPassword":
      return { type: "password", password: null };
    case "passphrase":
      return { type: "passphrase", passphrase: null };
    case "keyboardInteractive":
      return { type: "keyboardInteractive", answers: null };
  }
}

/**
 * Turns a UI callback into a prompt-channel handler: asks the user, then sends
 * the answer back under the prompt's id. A failing callback counts as a refusal.
 */
export function answerPrompts(
  ask: (prompt: ConnectPrompt) => Promise<PromptAnswer>,
  answer: (id: number, answer: PromptAnswer) => Promise<void> = sendPromptAnswer,
): (prompt: ConnectPrompt) => Promise<void> {
  return async (prompt) => {
    let reply: PromptAnswer;
    try {
      reply = await ask(prompt);
    } catch {
      reply = refusal(prompt);
    }
    await answer(prompt.id, reply);
  };
}

/** Progress and reconnect states share the ordered prompt Channel and expect no reply. */
export function connectPromptChannel(
  ask: (prompt: ConnectPrompt) => Promise<PromptAnswer>,
  updates?: ConnectUpdates,
): Channel<PromptMessage> {
  const handle = answerPrompts(ask);
  return new Channel<PromptMessage>((message) => {
    if (message.type === "progress") updates?.onProgress(message.progress);
    else if (message.type === "reconnect") updates?.onReconnect(message.state);
    else void handle(message);
  });
}

function sendPromptAnswer(id: number, answer: PromptAnswer): Promise<void> {
  return invoke("prompt_answer", { id, answer });
}

/**
 * Opens a Terminal on a saved Host, connecting first if needed. `ask` is
 * called for each question (host key, password, key passphrase,
 * keyboard-interactive). Rejects with a `CommandError`
 * (e.g. `kind: "hostKeyMismatch"`) when the connect fails. `durable` attaches to that running
 * Durable Terminal (a pane restored after a restart) instead of starting a shell. `tmuxSession`:
 * the tmux session its tmux view showed before the restart; the new shell attaches to it again.
 */
export async function openRemoteTerminal(
  hostId: HostId,
  size: TerminalSize,
  onEvent: (event: TerminalEvent) => void,
  ask: (prompt: ConnectPrompt) => Promise<PromptAnswer>,
  updates: ConnectUpdates,
  cwd?: string,
  expectedTarget?: SshLinkTarget,
  durable?: DurableTerminalAttach,
  tmuxSession?: TmuxSessionRef,
): Promise<{ id: TerminalId; savedHost: boolean }> {
  const onPrompt = connectPromptChannel(ask, updates);
  const events = new Channel<TerminalMessage>((message) =>
    onEvent(decodeTerminalMessage(message)),
  );
  return invoke("remote_terminal_open", { hostId, size, onEvent: events, onPrompt, cwd, expectedTarget, durable, tmuxSession });
}
