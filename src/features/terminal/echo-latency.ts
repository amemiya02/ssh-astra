import { useSyncExternalStore } from "react";

/**
 * How fast a remote Terminal's shell echoes typed characters, measured by Local echo
 * (`local-echo.ts`) from each keystroke to the write that shows it. Connection health can read it.
 */
export interface EchoLatency {
  /** Smoothed echo latency in ms. */
  latencyMs?: number;
  /** Predictions that were wrong or whose echo did not come in time. */
  misses: number;
}

const none: EchoLatency = { misses: 0 };

/** Every remote Terminal pane's echo latency in this Window, by pane id. */
export function createEchoLatencies() {
  const panes = new Map<string, EchoLatency>();
  const listeners = new Set<() => void>();
  const save = (paneId: string, next: EchoLatency) => {
    panes.set(paneId, next);
    listeners.forEach((listener) => listener());
  };
  const get = (paneId: string): EchoLatency => panes.get(paneId) ?? none;

  return {
    get,
    sample(paneId: string, latencyMs: number) {
      save(paneId, { ...get(paneId), latencyMs });
    },
    miss(paneId: string) {
      const current = get(paneId);
      save(paneId, { ...current, misses: current.misses + 1 });
    },
    /** The Terminal went away. */
    remove(paneId: string) {
      if (panes.delete(paneId)) listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const echoLatencies = createEchoLatencies();

export function useEchoLatency(paneId: string): EchoLatency {
  return useSyncExternalStore(echoLatencies.subscribe, () => echoLatencies.get(paneId));
}
