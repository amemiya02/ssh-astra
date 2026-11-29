import type { StoreApi } from "zustand/vanilla";
import type { HostsState } from "@/features/hosts/hostsStore";
import type { HostId } from "@/lib/ipc/hosts";
import { getSetting, setSetting, type SettingsSection } from "@/lib/storage";

/** A settings section that keeps something per Host, keyed by Host id. */
export type HostKeyed<T> = Readonly<Partial<Record<HostId, T>>>;

/** `record` without the Hosts not in `hostIds`; the same object when every Host still exists. */
export function forgetDeletedHosts<T>(record: HostKeyed<T>, hostIds: ReadonlySet<HostId>): HostKeyed<T> {
  const gone = Object.keys(record).filter((hostId) => !hostIds.has(hostId));
  if (gone.length === 0) return record;
  return Object.fromEntries(Object.entries(record).filter(([hostId]) => hostIds.has(hostId))) as HostKeyed<T>;
}

/**
 * Clears a Host's entry in `section` once it leaves the Host list (deleted here, in another
 * Window or by a sync), checked whenever the loaded list changes. Returns the unsubscribe call.
 */
export function forgetEntriesOfDeletedHosts<T>(
  store: Pick<StoreApi<HostsState>, "getState" | "subscribe">,
  section: SettingsSection<HostKeyed<T>>,
): () => void {
  const check = ({ status, tree }: HostsState) => {
    if (status !== "ready") return;
    const record = getSetting(section);
    const kept = forgetDeletedHosts(record, new Set(tree.hosts.map((host) => host.id)));
    if (kept !== record) setSetting(section, kept);
  };
  check(store.getState());
  return store.subscribe((state, previous) => {
    if (state.tree.hosts !== previous.tree.hosts || state.status !== previous.status) check(state);
  });
}
