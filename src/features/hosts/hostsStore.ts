import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import { readCommandError } from "@/lib/ipc/connect";
import * as forwardsIpc from "@/lib/ipc/forwards";
import type { ForwardDraft, ForwardId, PortForward } from "@/lib/ipc/forwards";
import * as hostsIpc from "@/lib/ipc/hosts";
import type { Bookmark, Group, GroupDefaults, GroupId, Host, HostBatchEdit, HostDraft, HostId, HostOsChange, HostTree, HostTreeChange, ImportChoices, ImportReport, ImportSummary } from "@/lib/ipc/hosts";
import * as sshKeysIpc from "@/lib/ipc/ssh-keys";
import { createSnapshotWatch } from "@/lib/ipc/watchSnapshot";
import type { MoveOp } from "./hostTree";

const ipc = { ...hostsIpc, ...forwardsIpc, ...sshKeysIpc };

/** The HostStore commands the hosts store uses (`@/lib/ipc/hosts`, `@/lib/ipc/forwards`, `@/lib/ipc/ssh-keys`); a fake in tests. */
export type HostsApi = Pick<
  typeof ipc,
  | "loadHostTree"
  | "saveHost"
  | "saveTemporaryHost"
  | "deleteHost"
  | "editHosts"
  | "addBookmark"
  | "renameBookmark"
  | "deleteBookmark"
  | "duplicateHost"
  | "allowLegacyAlgorithms"
  | "setUpKeySignIn"
  | "moveHost"
  | "moveGroup"
  | "createGroup"
  | "renameGroup"
  | "deleteGroup"
  | "setGroupDefaults"
  | "saveForward"
  | "deleteForward"
  | "commitHostImport"
  | "exportHosts"
  | "importHosts"
>;

export interface HostsState {
  tree: HostTree;
  status: "loading" | "ready" | "error";
  /** Why the Host list could not be loaded (e.g. a damaged file). */
  error: string | null;
  load(): Promise<void>;
  /** Adds a Host (no `id`) as the last one in `groupId` (absent: the top level), or saves edits to the Host with `id`. */
  saveHost(draft: HostDraft, id?: HostId, groupId?: GroupId | null): Promise<Host>;
  saveTemporaryHost(id: HostId, draft: HostDraft): Promise<Host>;
  addBookmark(hostId: HostId, path: string): Promise<void>;
  renameBookmark(hostId: HostId, path: string, name: string): Promise<void>;
  deleteBookmark(hostId: HostId, path: string): Promise<void>;
  deleteHost(id: HostId): Promise<void>;
  editHosts(ids: readonly HostId[], edit: HostBatchEdit): Promise<void>;
  /** Offers legacy algorithms to saved Host `id` from its next connect (a connect error's fix). */
  allowLegacyAlgorithms(id: HostId): Promise<Host>;
  /** Key sign-in setup with the SSH key `keyName`; the Host shows its new sign-in if the server took the key. */
  setUpKeySignIn: typeof sshKeysIpc.setUpKeySignIn;
  /** Saves a copy as `name` right after the original. */
  duplicateHost(id: HostId, name: string): Promise<Host>;
  /** Moves a Host or Group (drag and drop, "Move to"). */
  move(op: MoveOp): Promise<void>;
  createGroup(name: string, parentId: GroupId | null): Promise<Group>;
  renameGroup(id: GroupId, name: string): Promise<Group>;
  /** Deletes a Group; its contents move up into its parent. */
  deleteGroup(id: GroupId): Promise<void>;
  /** Replaces what a Group gives the Hosts inside it; every Host is shown resolved again. */
  setGroupDefaults(id: GroupId, defaults: GroupDefaults): Promise<void>;
  /** Adds a Port forward rule to a Host (no `id`), or saves edits to its rule `id`. */
  saveForward(hostId: HostId, draft: ForwardDraft, id?: ForwardId): Promise<PortForward>;
  /** Stops and deletes a Host's Port forward rule. */
  deleteForward(hostId: HostId, id: ForwardId): Promise<void>;
  /** Saves the checked entries of import preview `id`; reports imported, skipped and renamed entries. */
  commitHostImport(id: number, choices: ImportChoices): Promise<ImportReport>;
  /** Writes the Host list to an export file (never credentials). */
  exportHosts(path: string, ids?: readonly HostId[]): Promise<void>;
  /** Adds the Groups and Hosts of an export file; Hosts whose name is taken are skipped. */
  importHosts(path: string): Promise<ImportSummary>;
}

/**
 * The Host list as the UI sees it. Every change goes through the HostStore
 * first and is shown only once it is saved, so a refused change leaves the
 * list as it was; actions reject with the backend's `CommandError`.
 */
export function createHostsStore(api: HostsApi): StoreApi<HostsState> {
  return createStore<HostsState>()((set, get) => {
    let shared = false;
    const update = (change: (tree: HostTree) => HostTree) => {
      if (!shared) set({ tree: change(get().tree) });
    };
    // A command reply may describe the tree before an OS update just received on the channel.
    const osChanges = new Map<HostId, HostOsChange["detectedOs"]>();
    const withCurrentOs = (host: Host): Host => osChanges.has(host.id)
      ? { ...host, detectedOs: osChanges.get(host.id) ?? undefined }
      : host;
    // Other Host commands cannot change an existing Host's Bookmarks. Keep the
    // current list even if a Host or tree reply was produced before a Bookmark edit.
    const withCurrentBookmarks = (host: Host, current?: Host): Host => {
      if (!current || current.bookmarks === host.bookmarks) return host;
      const result = { ...host };
      if (current.bookmarks) result.bookmarks = current.bookmarks;
      else delete result.bookmarks;
      return result;
    };
    const replaceTree = (tree: HostTree) => {
      if (shared) return;
      const current = new Map(get().tree.hosts.map((host) => [host.id, host]));
      set({ tree: { ...tree, hosts: tree.hosts.map((host) => withCurrentBookmarks(withCurrentOs(host), current.get(host.id))) } });
    };
    const watch = createSnapshotWatch<HostTree, HostTreeChange>(
      api.loadHostTree,
      ({ shared: watching, groups, hosts }) => {
        osChanges.clear();
        shared = watching === true;
        set({ tree: { groups, hosts }, status: "ready", error: null });
      },
      (event) => {
        if ("tree" in event) {
          set({ tree: event.tree });
          return;
        }
        const { hostId, detectedOs } = event;
        osChanges.set(hostId, detectedOs);
        update((tree) => ({ ...tree, hosts: tree.hosts.map((host) => host.id === hostId ? withCurrentOs(host) : host) }));
      },
    );
    const publishHost = (saved: Host) => {
      if (shared) return saved;
      const host = withCurrentBookmarks(withCurrentOs(saved), get().tree.hosts.find((h) => h.id === saved.id));
      update((tree) => ({
        ...tree,
        hosts: tree.hosts.some((h) => h.id === host.id)
          ? tree.hosts.map((h) => (h.id === host.id ? host : h))
          : [...tree.hosts, host],
      }));
      return host;
    };
    const updateForwards = (hostId: HostId, change: (forwards: PortForward[]) => PortForward[]) =>
      update((tree) => ({
        ...tree,
        hosts: tree.hosts.map((h) => (h.id === hostId ? { ...h, forwards: change(h.forwards) } : h)),
      }));
    // Serialize Bookmark writes and their replies across panels. A double add
    // preserves a name and a rename cannot overtake a pending delete.
    let bookmarkWrite = Promise.resolve();
    const updateBookmark = (hostId: HostId, path: string, write: () => Promise<Bookmark | void>) => {
      const written = bookmarkWrite.then(async () => {
        const saved = await write();
        update((tree) => ({ ...tree, hosts: tree.hosts.map((host) => {
          if (host.id !== hostId) return host;
          const bookmarks = [...(host.bookmarks ?? [])];
          const at = bookmarks.findIndex((bookmark) => bookmark.path === path);
          if (at === -1 && saved) bookmarks.push(saved);
          else if (at !== -1) {
            if (saved) bookmarks[at] = saved;
            else bookmarks.splice(at, 1);
          }
          return { ...host, bookmarks };
        }) }));
      });
      bookmarkWrite = written.catch(() => {});
      return written;
    };
    return {
      tree: { groups: [], hosts: [] },
      status: "loading",
      error: null,

      async load() {
        try {
          await watch();
        } catch (e) {
          set({ status: "error", error: readCommandError(e).message });
        }
      },

      async saveHost(draft, id, groupId) {
        return publishHost(await api.saveHost(draft, id, groupId));
      },

      async saveTemporaryHost(id, draft) {
        return publishHost(await api.saveTemporaryHost(id, draft));
      },

      addBookmark(hostId, path) {
        return updateBookmark(hostId, path, () => api.addBookmark(hostId, path));
      },

      renameBookmark(hostId, path, name) {
        return updateBookmark(hostId, path, () => api.renameBookmark(hostId, path, name));
      },

      deleteBookmark(hostId, path) {
        return updateBookmark(hostId, path, () => api.deleteBookmark(hostId, path));
      },

      async deleteHost(id) {
        await api.deleteHost(id);
        osChanges.delete(id);
        update((tree) => ({ ...tree, hosts: tree.hosts.filter((h) => h.id !== id) }));
      },

      async editHosts(ids, edit) {
        const tree = await api.editHosts(ids, edit);
        if (edit.kind === "delete") {
          for (const id of ids) osChanges.delete(id);
        }
        replaceTree(tree);
      },

      async allowLegacyAlgorithms(id) {
        return publishHost(await api.allowLegacyAlgorithms(id));
      },

      async setUpKeySignIn(...args) {
        const outcome = await api.setUpKeySignIn(...args);
        if (outcome.host) publishHost(outcome.host);
        return outcome;
      },

      async duplicateHost(id, name) {
        const copy = await api.duplicateHost(id, name);
        update((tree) => {
          const hosts = [...tree.hosts];
          hosts.splice(hosts.findIndex((h) => h.id === id) + 1, 0, copy);
          return { ...tree, hosts };
        });
        return copy;
      },

      async move({ kind, id, parentId, index }) {
        const tree = kind === "host" ? await api.moveHost(id, parentId, index) : await api.moveGroup(id, parentId, index);
        replaceTree(tree);
      },

      async createGroup(name, parentId) {
        const created = await api.createGroup(name, parentId);
        update((tree) => ({ ...tree, groups: [...tree.groups, created] }));
        return created;
      },

      async renameGroup(id, name) {
        const renamed = await api.renameGroup(id, name);
        update((tree) => ({ ...tree, groups: tree.groups.map((g) => (g.id === id ? renamed : g)) }));
        return renamed;
      },

      async deleteGroup(id) {
        replaceTree(await api.deleteGroup(id));
      },

      async setGroupDefaults(id, defaults) {
        replaceTree(await api.setGroupDefaults(id, defaults));
      },

      async saveForward(hostId, draft, id) {
        const saved = await api.saveForward(hostId, draft, id);
        updateForwards(hostId, (forwards) =>
          forwards.some((f) => f.id === saved.id)
            ? forwards.map((f) => (f.id === saved.id ? saved : f))
            : [...forwards, saved],
        );
        return saved;
      },

      async deleteForward(hostId, id) {
        await api.deleteForward(hostId, id);
        updateForwards(hostId, (forwards) => forwards.filter((f) => f.id !== id));
      },

      async commitHostImport(id, choices) {
        const { tree, report } = await api.commitHostImport(id, choices);
        replaceTree(tree);
        return report;
      },

      exportHosts(...args) {
        return api.exportHosts(...args);
      },

      async importHosts(path) {
        const { summary, tree } = await api.importHosts(path);
        replaceTree(tree);
        return summary;
      },
    };
  });
}

/** The app's hosts store, backed by the Tauri HostStore commands. */
export const hostsStore = createHostsStore(ipc);

export function useHosts<T>(selector: (state: HostsState) => T): T {
  return useStore(hostsStore, selector);
}
