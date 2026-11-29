import { describe, expect, it, vi } from "vitest";
import type { RestorePreview } from "@/lib/ipc/backup";
import type { SyncPhase, SyncStatus, SyncTargetConfig, TargetPreview } from "@/lib/ipc/sync";
import { createSyncStore, type SyncApi } from "./sync-store";

const folder: SyncTargetConfig = { kind: "folder", path: "/Users/me/Dropbox/astra" };

function status(phase: SyncPhase): SyncStatus {
  return { phase, target: folder, lastSync: null, conflicts: [], keychain: true };
}

const emptyPreview: RestorePreview = {
  added: [{ kind: "host", id: "h1", name: "web" }],
  changed: [], removed: [], conflicts: [], clashes: [], settings: [], notices: [],
};

function fakeApi(overrides: Partial<SyncApi> = {}) {
  let push: (status: SyncStatus) => void = () => {};
  const api: SyncApi = {
    watchSync: vi.fn(async (onChange) => {
      push = onChange;
      return status({ type: "off" });
    }),
    pickFolder: vi.fn(async () => folder.path),
    previewSyncTarget: vi.fn(async (_target, passphrase): Promise<TargetPreview> =>
      ({ existing: true, preview: passphrase ? emptyPreview : null })),
    enableSync: vi.fn(async () => {}),
    unlockSync: vi.fn(async () => {}),
    ...overrides,
  };
  return { api, push: (next: SyncStatus) => push(next) };
}

describe("sync status", () => {
  it("follows the status the backend pushes", async () => {
    const { api, push } = fakeApi();
    const store = createSyncStore(api, () => {});
    await store.getState().watch();
    expect(store.getState().status?.phase).toEqual({ type: "off" });
    push(status({ type: "conflicts", count: 2 }));
    expect(store.getState().status?.phase).toEqual({ type: "conflicts", count: 2 });
  });

  it("gives one notice per new kind of failure", async () => {
    const { api, push } = fakeApi();
    const notify = vi.fn();
    const store = createSyncStore(api, notify);
    await store.getState().watch();
    for (const phase of [
      { type: "failed", kind: "notFound" },
      { type: "syncing" },
      { type: "failed", kind: "notFound" },
      { type: "failed", kind: "wrongPassphrase" },
      { type: "idle" },
      { type: "failed", kind: "wrongPassphrase" },
    ] as SyncPhase[]) push(status(phase));
    expect(notify.mock.calls).toEqual([["notFound"], ["wrongPassphrase"], ["wrongPassphrase"]]);
  });
});

describe("turning sync on", () => {
  it("joins a folder that already holds a sync file after a preview", async () => {
    const { api } = fakeApi();
    const store = createSyncStore(api, () => {});
    await store.getState().startSetup();
    expect(store.getState().setup).toMatchObject({ type: "join", target: folder });
    expect(api.previewSyncTarget).toHaveBeenCalledWith(folder, null);

    await store.getState().join("a long passphrase");
    expect(store.getState().setup).toMatchObject({ type: "confirm", preview: emptyPreview });
    expect(api.enableSync).not.toHaveBeenCalled();

    expect(await store.getState().confirm()).toBe(true);
    expect(api.enableSync).toHaveBeenCalledWith(folder, "a long passphrase");
    expect(store.getState().setup).toEqual({ type: "idle" });
  });

  it("creates a passphrase for an empty folder", async () => {
    const { api } = fakeApi({ previewSyncTarget: vi.fn(async () => ({ existing: false, preview: null })) });
    const store = createSyncStore(api, () => {});
    await store.getState().startSetup();
    expect(store.getState().setup).toMatchObject({ type: "create" });
    expect(await store.getState().create("short", "short")).toBe(false);
    expect(store.getState().setup).toMatchObject({ type: "create", error: "tooShort" });
    expect(await store.getState().create("a long passphrase", "a long passphrase")).toBe(true);
    expect(api.enableSync).toHaveBeenCalledWith(folder, "a long passphrase");
  });

  it("keeps the passphrase step open with the reason when it is wrong", async () => {
    const { api } = fakeApi({
      previewSyncTarget: vi.fn(async (_target, passphrase) => {
        if (passphrase) throw { kind: "wrongPassphrase", message: "wrong" };
        return { existing: true, preview: null };
      }),
    });
    const store = createSyncStore(api, () => {});
    await store.getState().startSetup();
    await store.getState().join("not the one");
    expect(store.getState().setup).toMatchObject({ type: "join", error: "wrongPassphrase" });
  });

  it("does nothing when no folder is picked", async () => {
    const { api } = fakeApi({ pickFolder: vi.fn(async () => null) });
    const store = createSyncStore(api, () => {});
    await store.getState().startSetup();
    expect(store.getState().setup).toEqual({ type: "idle" });
  });
});
