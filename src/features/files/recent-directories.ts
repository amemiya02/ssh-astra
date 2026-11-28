import type { StoreApi } from "zustand/vanilla";
import { hostsStore, type HostsState } from "@/features/hosts/hostsStore";
import type { HostId } from "@/lib/ipc/hosts";
import { defineSection, getSetting, setSetting } from "@/lib/storage";

/** How long a shell must stay in a directory before it counts as visited. */
export const recentDirectoryDwell = 3000;
/** Directories kept per Host. */
export const maxRecentDirectories = 20;

export interface RecentDirectory {
  path: string;
  /** When the visit counted, in milliseconds. */
  at: number;
}

/** Each Host's recent directories, newest first. */
export type RecentDirectoryHistory = Readonly<Partial<Record<HostId, readonly RecentDirectory[]>>>;

/** `/srv/` and `/srv` are one directory; `/` stays. */
const normalPath = (path: string) => path.length > 1 ? path.replace(/\/+$/, "") || "/" : path;

function parseList(raw: unknown): RecentDirectory[] {
  if (!Array.isArray(raw)) return [];
  const visits = raw.flatMap((item): RecentDirectory[] => {
    if (typeof item !== "object" || item === null) return [];
    const { path, at } = item as Record<string, unknown>;
    if (typeof path !== "string" || path === "" || typeof at !== "number" || !Number.isSafeInteger(at)) return [];
    return [{ path: normalPath(path), at }];
  });
  const seen = new Set<string>();
  return visits
    .sort((a, b) => b.at - a.at)
    .filter(({ path }) => !seen.has(path) && seen.add(path))
    .slice(0, maxRecentDirectories);
}

/**
 * The directories remote Terminals' shells stayed in, by Host (local data: never in a Backup;
 * Temporary Hosts are not recorded). The palette offers them; the File panel may too.
 */
export const recentDirectoriesSetting = defineSection<RecentDirectoryHistory>("recentDirectories", {}, (raw) => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).flatMap(([hostId, list]) => {
    const visits = parseList(list);
    return visits.length > 0 ? [[hostId, visits]] : [];
  }));
});

/** A Host's recent directories, most recent first. */
export function recentDirectories(history: RecentDirectoryHistory, hostId: HostId): string[] {
  return (history[hostId] ?? []).map(({ path }) => path);
}

/** `history` with `path` as the Host's most recent directory, listed once, the oldest dropped past the limit. */
export function noteDirectory(history: RecentDirectoryHistory, hostId: HostId, path: string, time: number): RecentDirectoryHistory {
  const normal = normalPath(path);
  const rest = (history[hostId] ?? []).filter((visit) => visit.path !== normal);
  return { ...history, [hostId]: [{ path: normal, at: time }, ...rest].slice(0, maxRecentDirectories) };
}

/** `history` without the Hosts not in `hostIds`; the same object when every Host still exists. */
export function forgetDeletedHosts(history: RecentDirectoryHistory, hostIds: ReadonlySet<HostId>): RecentDirectoryHistory {
  const gone = Object.keys(history).filter((hostId) => !hostIds.has(hostId));
  if (gone.length === 0) return history;
  return Object.fromEntries(Object.entries(history).filter(([hostId]) => hostIds.has(hostId)));
}

/**
 * Clears a Host's directories once it leaves the Host list (deleted here, in another Window or by
 * a sync), checked whenever the loaded list changes. Returns the unsubscribe call.
 */
export function forgetDirectoriesOfDeletedHosts(store: Pick<StoreApi<HostsState>, "getState" | "subscribe">): () => void {
  const check = ({ status, tree }: HostsState) => {
    if (status !== "ready") return;
    const history = getSetting(recentDirectoriesSetting);
    const kept = forgetDeletedHosts(history, new Set(tree.hosts.map((host) => host.id)));
    if (kept !== history) setSetting(recentDirectoriesSetting, kept);
  };
  check(store.getState());
  return store.subscribe((state, previous) => {
    if (state.tree.hosts !== previous.tree.hosts || state.status !== previous.status) check(state);
  });
}

/** Records a Host's directory in the settings file, unless the Host was deleted meanwhile. */
function remember(hostId: HostId, path: string): void {
  if (!hostsStore.getState().tree.hosts.some((host) => host.id === hostId)) return;
  setSetting(recentDirectoriesSetting, noteDirectory(getSetting(recentDirectoriesSetting), hostId, path, Date.now()));
}

/**
 * Turns remote Terminals' directory reports into visits: a directory counts once its pane's shell
 * has reported it and no other for `recentDirectoryDwell`. Temporary Hosts are ignored.
 */
export function createDirectoryVisits(record: (hostId: HostId, path: string) => void = remember) {
  const panes = new Map<string, { hostId: HostId; path: string; timer?: ReturnType<typeof setTimeout> }>();
  const leave = (paneId: string) => {
    clearTimeout(panes.get(paneId)?.timer);
    panes.delete(paneId);
  };
  return {
    /** The pane's shell reported `path`. */
    report(paneId: string, host: { id: HostId; temporary?: boolean }, path: string) {
      const current = panes.get(paneId);
      if (current?.hostId === host.id && current.path === path) return;
      leave(paneId);
      if (host.temporary) return;
      const pane: { hostId: HostId; path: string; timer?: ReturnType<typeof setTimeout> } = { hostId: host.id, path };
      pane.timer = setTimeout(() => {
        pane.timer = undefined;
        record(host.id, path);
      }, recentDirectoryDwell);
      panes.set(paneId, pane);
    },
    /** The pane's Terminal ended or its directory is no longer known. */
    leave,
  };
}

export type DirectoryVisits = ReturnType<typeof createDirectoryVisits>;

/**
 * Reports the directory a File panel shows to `visits` under `key` while its session is open, so
 * staying there for `recentDirectoryDwell` counts as a visit. Returns the stop call.
 */
export function followDirectoryVisits(
  store: Pick<StoreApi<{ phase: string; path: string | null }>, "getState" | "subscribe">,
  hostId: HostId,
  key: string,
  visits: DirectoryVisits,
): () => void {
  const check = ({ phase, path }: { phase: string; path: string | null }) => {
    if (phase === "open" && path !== null) visits.report(key, { id: hostId }, path);
    else visits.leave(key);
  };
  check(store.getState());
  const stop = store.subscribe((state, previous) => {
    if (state.phase !== previous.phase || state.path !== previous.path) check(state);
  });
  return () => {
    stop();
    visits.leave(key);
  };
}

/** The app's directory visits, recorded in `recentDirectoriesSetting`. */
export const directoryVisits = createDirectoryVisits();
