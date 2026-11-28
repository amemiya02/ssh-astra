import { invoke } from "@tauri-apps/api/core";
import { connectPromptChannel, type ConnectPrompt, type PromptAnswer } from "./connect";
import type { HostId } from "./hosts";

/** Answers the connect's questions (host key, password, ...). */
type Ask = (prompt: ConnectPrompt) => Promise<PromptAnswer>;

/** A Durable Terminal running on a Host (`sshastra_core::ssh::durable::RunningDurable`). */
export interface RunningDurable {
  id: string;
  /** Its shell's process id on the Host. */
  pid: number;
  /** When its shell started, in Unix milliseconds. */
  startedAt: number;
  /** A tab (in this or another app) is attached to it. */
  attached: boolean;
}

/** What SSH Astra keeps on a Host (`~/.sshastra`). */
export interface HostFiles {
  /** The absolute path of `~/.sshastra` on the Host. */
  dir: string;
  /** Paths relative to `dir`. */
  files: { path: string; size: number }[];
  terminals: RunningDurable[];
}

/** The Durable Terminals running on the Host. Connects (or shares the open Connection) first. */
export function listDurableTerminals(hostId: HostId, ask: Ask): Promise<RunningDurable[]> {
  return invoke("durable_terminals_list", { hostId, onPrompt: connectPromptChannel(ask) });
}

/** Ends a Durable Terminal on the Host. One that already ended is no error. */
export function endDurableTerminal(hostId: HostId, id: string, ask: Ask): Promise<void> {
  return invoke("durable_terminal_end", { hostId, id, onPrompt: connectPromptChannel(ask) });
}

export function hostAppFiles(hostId: HostId, ask: Ask): Promise<HostFiles> {
  return invoke("durable_host_files", { hostId, onPrompt: connectPromptChannel(ask) });
}

/** Ends every Durable Terminal on the Host, then removes `~/.sshastra`. */
export function clearHostAppFiles(hostId: HostId, ask: Ask): Promise<void> {
  return invoke("durable_host_files_clear", { hostId, onPrompt: connectPromptChannel(ask) });
}
