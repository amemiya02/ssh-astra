import type { StoreApi } from "zustand/vanilla";
import { forgetEntriesOfDeletedHosts, type HostKeyed } from "@/features/hosts/host-keyed-settings";
import type { HostsState } from "@/features/hosts/hostsStore";
import type { HostId } from "@/lib/ipc/hosts";
import { defineSection } from "@/lib/storage";

/** Which of a Host's listening ports were already there, and which are new. */
export interface ListeningPortMarks {
  /** Every port any look found during this run (a port that closes stays in it). */
  readonly seen: ReadonlySet<number>;
  /** Ports that appeared after the first look and still listen, not yet seen by the user. */
  readonly fresh: ReadonlySet<number>;
}

/**
 * The marks after a probe found `ports` (pure). The first look (`previous` undefined) marks
 * nothing; later a port is new when no earlier look found it, and stays new while it listens.
 * A port that comes back (a restarted service) is not new.
 */
export function noteListeningPorts(previous: ListeningPortMarks | undefined, ports: readonly number[]): ListeningPortMarks {
  if (previous === undefined) return { seen: new Set(ports), fresh: new Set() };
  const listening = new Set(ports);
  const fresh = new Set([...previous.fresh].filter((port) => listening.has(port)));
  for (const port of ports) if (!previous.seen.has(port)) fresh.add(port);
  return { seen: new Set([...previous.seen, ...ports]), fresh };
}

/** The marks once the user has seen the list: nothing is new any more. */
export function portsSeen(marks: ListeningPortMarks): ListeningPortMarks {
  return marks.fresh.size === 0 ? marks : { seen: marks.seen, fresh: new Set() };
}

/**
 * Each Host's marks for this run, in memory only: kept when the tab is hidden so ports that
 * appear meanwhile are new on return.
 */
export const listeningPortMarks = new Map<HostId, ListeningPortMarks>();

const validPort = (port: unknown): port is number => Number.isInteger(port) && (port as number) >= 1 && (port as number) <= 65535;

/** Ignored ports by Host id, ascending. */
export type IgnoredListeningPorts = HostKeyed<readonly number[]>;

const sortedPorts = (ports: Iterable<number>) => [...new Set(ports)].sort((a, b) => a - b);

/**
 * The listening ports the user chose to ignore, by Host (local: a view preference of this
 * computer, never in a Backup). Ignored ports are left out of the Listening ports list.
 */
export const ignoredListeningPortsSetting = defineSection<IgnoredListeningPorts>("ignoredListeningPorts", {}, (raw) => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).flatMap(([hostId, list]) => {
    const ports = Array.isArray(list) ? sortedPorts(list.filter(validPort)) : [];
    return ports.length > 0 ? [[hostId, ports]] : [];
  }));
});

/** A Host's ignored ports, ascending. */
export function ignoredPorts(ignored: IgnoredListeningPorts, hostId: HostId): readonly number[] {
  return ignored[hostId] ?? [];
}

/** `ignored` with `port` ignored on the Host or not; a Host left with none drops out. */
export function setPortIgnored(ignored: IgnoredListeningPorts, hostId: HostId, port: number, ignore: boolean): IgnoredListeningPorts {
  const current = ignoredPorts(ignored, hostId);
  const ports = ignore ? sortedPorts([...current, port]) : current.filter((other) => other !== port);
  const rest = Object.fromEntries(Object.entries(ignored).filter(([other]) => other !== hostId));
  return ports.length > 0 ? { ...rest, [hostId]: ports } : rest;
}

/** Clears a Host's ignored ports once it leaves the Host list. Returns the unsubscribe call. */
export function forgetIgnoredPortsOfDeletedHosts(store: Pick<StoreApi<HostsState>, "getState" | "subscribe">): () => void {
  return forgetEntriesOfDeletedHosts(store, ignoredListeningPortsSetting);
}
