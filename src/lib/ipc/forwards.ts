import { Channel, invoke } from "@tauri-apps/api/core";
import { connectPromptChannel, type ConnectPrompt, type PromptAnswer } from "./connect";
import type { HostId } from "./hosts";

/** Mirrors `sshastra_core::forward::ForwardId`. */
export type ForwardId = string;

/**
 * What a Port forward tunnels (`sshastra_core::forward::ForwardKind`), tagged by `type` and stored
 * flat next to the rule's `id`, `label` and `autoStart`. The same shape is used by the hosts file
 * and Host list import/export; `ssh -L/-R/-D` map onto `local`/`remote`/`dynamic`.
 */
export type ForwardKind =
  | {
      /** `ssh -L`: listens here, carries each connection to `remoteHost:remotePort` as the server sees it. */
      type: "local";
      /** Where it listens on this machine; 127.0.0.1 unless the user chose otherwise. */
      bindAddress: string;
      /** 0 for an automatic port, chosen each time it starts. */
      bindPort: number;
      remoteHost: string;
      remotePort: number;
    }
  | {
      /** `ssh -R`: the server listens, each connection is carried to `localHost:localPort` from here. */
      type: "remote";
      /** Where the server listens; "localhost" (its loopback only) unless the user chose otherwise. */
      bindAddress: string;
      /** 0 for an automatic port, which the server chooses each time it starts. */
      bindPort: number;
      localHost: string;
      localPort: number;
    }
  | {
      /** `ssh -D`: a SOCKS5 proxy here; the server opens each destination. */
      type: "dynamic";
      bindAddress: string;
      bindPort: number;
    }
  | {
      /** An HTTP CONNECT proxy here; the server opens each destination. */
      type: "http";
      bindAddress: string;
      bindPort: number;
    };

export type ForwardType = ForwardKind["type"];

/** A rule's editable fields (`sshastra_core::forward::ForwardDraft`). */
export type ForwardDraft = {
  label: string;
  /**
   * Start the rule whenever the Host connects; for an on-demand rule, when the app opens (the
   * first Window registers `watchForwardPrompts`).
   */
  autoStart: boolean;
  /**
   * On demand: it listens with no Connection and connects when a program arrives, letting the
   * Connection go once idle. Only for kinds listening here (not `remote`); absent means off.
   */
  onDemand?: boolean;
} & ForwardKind;

/** A saved Port forward rule on a Host (`sshastra_core::forward::PortForward`). */
export type PortForward = { id: ForwardId } & ForwardDraft;

/**
 * A rule's state (`sshastra_core::forward::ForwardStatus`). A running rule says the port it
 * listens on: its own, or the one chosen for an automatic port (`bindPort` 0).
 */
export type ForwardStatus =
  | { state: "stopped" }
  /** An on-demand rule listening on `port` with no Connection; `lastError` is why the last connect failed. */
  | { state: "waiting"; port: number; lastError?: string }
  | { state: "running"; port: number }
  | { state: "failed"; reason: string };

/** A rule's state changed (`sshastra_core::forward::ForwardEvent`). */
export interface ForwardEvent {
  hostId: HostId;
  forwardId: ForwardId;
  status: ForwardStatus;
}

/**
 * Sends every later state change to `onEvent` and resolves with the rules
 * running or failed now. One watcher at a time: a new call replaces the old.
 */
export function watchForwards(onEvent: (event: ForwardEvent) => void): Promise<ForwardEvent[]> {
  let channel: Channel<ForwardEvent>;
  try {
    channel = new Channel<ForwardEvent>(onEvent);
  } catch {
    return Promise.resolve([]);
  }
  return invoke<ForwardEvent[]>("forwards_watch", { onEvent: channel });
}

/** Adds a rule to a Host (no `id`), or replaces the rule with `id`. */
export function saveForward(hostId: HostId, draft: ForwardDraft, id?: ForwardId): Promise<PortForward> {
  return invoke<PortForward>("forward_save", { hostId, id: id ?? null, draft });
}

/** Stops and deletes a rule. */
export function deleteForward(hostId: HostId, id: ForwardId): Promise<void> {
  return invoke("forward_delete", { hostId, id });
}

/**
 * Starts a rule, connecting to its Host first if needed (`ask` answers the
 * connect's questions, as for a Terminal). Rejects with a `CommandError`, e.g.
 * `kind: "portInUse"`.
 */
export function startForward(
  hostId: HostId,
  id: ForwardId,
  ask: (prompt: ConnectPrompt) => Promise<PromptAnswer>,
): Promise<void> {
  const onPrompt = connectPromptChannel(ask);
  return invoke("forward_start", { hostId, id, onPrompt });
}

/**
 * Sends this Window's share of the questions on-demand rules ask when a program makes them connect
 * (to the Window that started the rule while it is open, else the latest to register) to `ask`.
 * The first Window to call it also starts the on-demand rules set to start with the app.
 */
export function watchForwardPrompts(ask: (prompt: ConnectPrompt) => Promise<PromptAnswer>): Promise<void> {
  return invoke("forwards_prompts", { onPrompt: connectPromptChannel(ask) });
}

export function stopForward(id: ForwardId): Promise<void> {
  return invoke("forward_stop", { id });
}

/** A TCP port the Host listens on (`sshastra_core::forward::ListeningPort`). */
export interface ListeningPort {
  port: number;
  /** Where it listens: `0.0.0.0` / `::` / `*` (every address), a loopback or an interface address. */
  addresses: string[];
  /** The programs that own it, when the Host's tools could tell. */
  processes: string[];
  /** The address a local forward reaches it at, as the server sees it. */
  target: string;
}

/** What a probe found (`sshastra_core::forward::PortDiscovery`). */
export type PortDiscovery = { state: "ports"; ports: ListeningPort[] } | { state: "unavailable" };

/**
 * Probes the ports the Host listens on over its live Connection. Never connects: rejects with
 * `kind: "notConnected"` when the Host has none.
 */
export function listeningPorts(hostId: HostId): Promise<PortDiscovery> {
  return invoke<PortDiscovery>("forwards_listening_ports", { hostId });
}
