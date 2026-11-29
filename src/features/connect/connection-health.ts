import { useSyncExternalStore } from "react";
import { echoLatencies } from "@/features/terminal/echo-latency";
import type { ConnectionHealth } from "@/lib/ipc/terminal";

export type { ConnectionHealth };

/** Echo latency at or above this makes a connected Terminal slow (the core's `SLOW_REPLY`). */
export const slowEchoMs = 500;

const rank: Record<ConnectionHealth, number> = { normal: 0, slow: 1, unresponsive: 2 };

/** A connected pane's health: the core's (`ssh::health`), or slow when its echoes come back late. */
export function paneHealth(core: ConnectionHealth, echoLatencyMs: number | undefined): ConnectionHealth {
  if (core === "normal" && echoLatencyMs !== undefined && echoLatencyMs >= slowEchoMs) return "slow";
  return core;
}

export function worstHealth(healths: Iterable<ConnectionHealth>): ConnectionHealth {
  let worst: ConnectionHealth = "normal";
  for (const health of healths) if (rank[health] > rank[worst]) worst = health;
  return worst;
}

type EchoLatencies = Pick<typeof echoLatencies, "get" | "subscribe">;

/**
 * Connection health of every connected remote Terminal pane in this Window, by pane id, with its
 * Host. Remote Terminals report the core's health while connected and clear it when the Connection
 * goes away; a pane not reported is normal.
 */
export function createConnectionHealths(echo: EchoLatencies = echoLatencies) {
  const panes = new Map<string, { hostId: string; core: ConnectionHealth }>();
  const listeners = new Set<() => void>();
  let version = 0;
  const changed = () => {
    version++;
    listeners.forEach((listener) => listener());
  };
  const pane = (paneId: string): ConnectionHealth => {
    const entry = panes.get(paneId);
    return entry ? paneHealth(entry.core, echo.get(paneId).latencyMs) : "normal";
  };
  echo.subscribe(changed);

  return {
    report(paneId: string, hostId: string, core: ConnectionHealth) {
      const entry = panes.get(paneId);
      if (entry?.hostId === hostId && entry.core === core) return;
      panes.set(paneId, { hostId, core });
      changed();
    },
    clear(paneId: string) {
      if (panes.delete(paneId)) changed();
    },
    pane,
    /** The worst health of the Host's connected panes. */
    host(hostId: string): ConnectionHealth {
      return worstHealth([...panes].filter(([, entry]) => entry.hostId === hostId).map(([id]) => pane(id)));
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Changes whenever anything above may have. */
    snapshot(): number {
      return version;
    },
  };
}

export const connectionHealths = createConnectionHealths();

/** `pane` and `host` lookups; the component re-renders on every health change. */
export function useConnectionHealths(): Pick<ReturnType<typeof createConnectionHealths>, "pane" | "host"> {
  useSyncExternalStore(connectionHealths.subscribe, connectionHealths.snapshot);
  return { pane: connectionHealths.pane, host: connectionHealths.host };
}

export function usePaneHealth(paneId: string): ConnectionHealth {
  useSyncExternalStore(connectionHealths.subscribe, connectionHealths.snapshot);
  return connectionHealths.pane(paneId);
}
