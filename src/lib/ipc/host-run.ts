import { Channel, invoke } from "@tauri-apps/api/core";
import { connectPromptChannel, type CommandError, type ConnectPrompt, type PromptAnswer } from "./connect";
import type { HostId } from "./hosts";

/**
 * One Host's progress in a run on several Hosts (`HostRunMessage` in `commands/host_run.rs`).
 * `finished` and `failed` are a Host's last message; a Host the run stopped, or never reached,
 * fails with `error.kind` `stopped`.
 */
export type HostRunMessage =
  | { type: "connecting"; hostId: HostId }
  | { type: "running"; hostId: HostId }
  | { type: "finished"; hostId: HostId; exitCode: number; stdout: string; stderr: string }
  | { type: "failed"; hostId: HostId; error: CommandError };

/** At most this many Hosts connect or run at once (`MAX_CONCURRENT_HOSTS` in the core). */
export const maxConcurrentHosts = 8;
/** The longest a command may run on one Host, in seconds (`MAX_HOST_RUN_TIMEOUT`). */
export const maxHostRunTimeoutSeconds = 3600;

export interface HostRunRequest {
  runId: string;
  /** Each Host and its command, with that Host's values filled in. */
  targets: readonly { hostId: HostId; command: string }[];
  timeoutSeconds: number;
}

/**
 * Runs each command on its Host without a Terminal, connecting as usual (`ask` answers the
 * connects' questions). Resolves once every Host finished or the run was stopped.
 */
export function runOnHosts(
  { runId, targets, timeoutSeconds }: HostRunRequest,
  onMessage: (message: HostRunMessage) => void,
  ask: (prompt: ConnectPrompt) => Promise<PromptAnswer>,
): Promise<void> {
  return invoke("host_run_start", {
    runId,
    targets,
    timeoutSeconds,
    onEvent: new Channel<HostRunMessage>(onMessage),
    onPrompt: connectPromptChannel(ask),
  });
}

/** Stops a run: Hosts not reached yet are skipped, the rest end now. */
export function stopHostRun(runId: string): Promise<void> {
  return invoke("host_run_stop", { runId });
}
