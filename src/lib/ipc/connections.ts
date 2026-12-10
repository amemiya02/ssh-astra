import { Channel, invoke } from "@tauri-apps/api/core";
import { connectPromptChannel, type ConnectProgress, type ConnectPrompt, type PromptAnswer } from "./connect";
import type { GroupId, HostDraft, HostId } from "./hosts";

/** A Host's Connection started or stopped being held by "Connect only" (`sshastra_core::ssh::HeldEvent`). */
export interface HeldEvent {
  hostId: HostId;
  held: boolean;
}

/**
 * Sends every later change to `onEvent` and resolves with the Hosts held connected now. One
 * watcher at a time: a new call replaces the old.
 */
export function watchConnections(onEvent: (event: HeldEvent) => void): Promise<HostId[]> {
  let channel: Channel<HeldEvent>;
  try {
    channel = new Channel<HeldEvent>(onEvent);
  } catch {
    return Promise.resolve([]);
  }
  return invoke<HostId[]>("connections_watch", { onEvent: channel });
}

/**
 * "Connect only": connects to the Host (`ask` answers the connect's questions), starts its
 * auto-start Port forwards and keeps the Connection open with no Terminal.
 */
export function connectHost(hostId: HostId, ask: (prompt: ConnectPrompt) => Promise<PromptAnswer>): Promise<void> {
  const onPrompt = connectPromptChannel(ask);
  return invoke("host_connect", { hostId, onPrompt });
}

/**
 * Authenticates using the Host editor's draft and closes the private Connection. A new
 * Host's draft takes the defaults of `groupId`, where it will be saved. `onProgress` hears each
 * step of every hop (resolve, knock, reach, host key, log in).
 */
export function testHostConnection(
  draft: HostDraft,
  id: HostId | undefined,
  ask: (prompt: ConnectPrompt) => Promise<PromptAnswer>,
  groupId?: GroupId | null,
  onProgress?: (progress: ConnectProgress) => void,
): Promise<void> {
  const onPrompt = connectPromptChannel(ask, onProgress && { onProgress, onReconnect() {} });
  return invoke("host_test_connection", { id: id ?? null, draft, groupId: groupId ?? null, onPrompt });
}

/** Ends "Connect only": stops the Host's Port forwards and lets the Connection go. */
export function disconnectHost(hostId: HostId): Promise<void> {
  return invoke("host_disconnect", { hostId });
}
