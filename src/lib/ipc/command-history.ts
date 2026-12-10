import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { unlistenLater } from "@/lib/utils";
import type { HostId } from "./hosts";

/** One recorded command line: how often it ran and when last (Unix milliseconds). */
export interface HistoryEntry {
  command: string;
  count: number;
  lastUsed: number;
}

/** A saved Host's recorded commands, most recently used first. */
export function listCommandHistory(hostId: HostId): Promise<HistoryEntry[]> {
  return invoke("command_history_list", { hostId });
}

/** Forgets one command line of a saved Host's history. */
export function removeCommandHistory(hostId: HostId, command: string): Promise<void> {
  return invoke("command_history_remove", { hostId, command });
}

export function clearCommandHistory(hostId: HostId): Promise<void> {
  return invoke("command_history_clear", { hostId });
}

/** The native event carries a Host ID only. Command text stays in the history read. */
export function watchCommandHistory(hostId: HostId, refresh: () => void): () => void {
  if (!isTauri()) return () => undefined;
  let active = true;
  const subscription = listen<HostId>("command-history-changed", ({ payload }) => {
    if (active && payload === hostId) refresh();
  });
  // Subscribe before reading, so a concurrent write always invalidates that snapshot.
  void subscription.then(() => { if (active) refresh(); }, () => { if (active) refresh(); });
  const unlisten = unlistenLater(subscription);
  return () => {
    active = false;
    unlisten();
  };
}
