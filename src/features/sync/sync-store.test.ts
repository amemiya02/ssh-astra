import { describe, expect, it, vi } from "vitest";
import type { RestorePreview } from "@/lib/ipc/backup";
import type { SyncPhase, SyncStatus, SyncTargetConfig, TargetPreview } from "@/lib/ipc/sync";
import { createSyncStore, webDavUrlProblem, type SyncApi } from "./sync-store";

const folder = { kind: "folder", path: "/Users/me/Dropbox/astra" } satisfies SyncTargetConfig;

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
    setSyncPassword: vi.fn(async () => {}),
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

async function startFolderSetup(store: ReturnType<typeof createSyncStore>) {
  store.getState().startSetup();
  expect(store.getState().setup).toEqual({ type: "choose" });
  await store.getState().chooseFolder();
}

describe("turning sync on", () => {
  it("joins a folder that already holds a sync file after a preview", async () => {
    const { api } = fakeApi();
    const store = createSyncStore(api, () => {});
    await startFolderSetup(store);
    expect(store.getState().setup).toMatchObject({ type: "join", target: folder });
    expect(api.previewSyncTarget).toHaveBeenCalledWith(folder, null, null);

    await store.getState().join("a long passphrase");
    expect(store.getState().setup).toMatchObject({ type: "confirm", preview: emptyPreview });
    expect(api.enableSync).not.toHaveBeenCalled();

    expect(await store.getState().confirm()).toBe(true);
    expect(api.enableSync).toHaveBeenCalledWith(folder, "a long passphrase", null);
    expect(store.getState().setup).toEqual({ type: "idle" });
  });

  it("creates a passphrase for an empty folder", async () => {
    const { api } = fakeApi({ previewSyncTarget: vi.fn(async () => ({ existing: false, preview: null })) });
    const store = createSyncStore(api, () => {});
    await startFolderSetup(store);
    expect(store.getState().setup).toMatchObject({ type: "create" });
    expect(await store.getState().create("short", "short")).toBe(false);
    expect(store.getState().setup).toMatchObject({ type: "create", error: "tooShort" });
    expect(await store.getState().create("a long passphrase", "a long passphrase")).toBe(true);
    expect(api.enableSync).toHaveBeenCalledWith(folder, "a long passphrase", null);
  });

  it("keeps the passphrase step open with the reason when it is wrong", async () => {
    const { api } = fakeApi({
      previewSyncTarget: vi.fn(async (_target, passphrase) => {
        if (passphrase) throw { kind: "wrongPassphrase", message: "wrong" };
        return { existing: true, preview: null };
      }),
    });
    const store = createSyncStore(api, () => {});
    await startFolderSetup(store);
    await store.getState().join("not the one");
    expect(store.getState().setup).toMatchObject({ type: "join", error: "wrongPassphrase" });
  });

  it("stays on the choice of target when no folder is picked", async () => {
    const { api } = fakeApi({ pickFolder: vi.fn(async () => null) });
    const store = createSyncStore(api, () => {});
    await startFolderSetup(store);
    expect(store.getState().setup).toEqual({ type: "choose" });
  });
});

describe("a WebDAV target", () => {
  const webdav: SyncTargetConfig = { kind: "webdav", url: "https://dav.example/sync", username: "me" };

  it("joins with the user name and password, which go to the keychain only when sync turns on", async () => {
    const { api } = fakeApi();
    const store = createSyncStore(api, () => {});
    store.getState().startSetup();
    store.getState().chooseWebDav();
    expect(store.getState().setup).toMatchObject({ type: "webdav", error: null });

    await store.getState().openWebDav(" https://dav.example/sync ", "me", "dav password");
    expect(api.previewSyncTarget).toHaveBeenCalledWith(webdav, null, "dav password");
    expect(store.getState().setup).toMatchObject({ type: "join", target: webdav });

    await store.getState().join("a long passphrase");
    expect(api.previewSyncTarget).toHaveBeenLastCalledWith(webdav, "a long passphrase", "dav password");
    expect(await store.getState().confirm()).toBe(true);
    expect(api.enableSync).toHaveBeenCalledWith(webdav, "a long passphrase", "dav password");
  });

  it("keeps the WebDAV step open with its own reason for a refused sign-in or certificate", async () => {
    for (const kind of ["unauthorized", "certificate"]) {
      const { api } = fakeApi({
        previewSyncTarget: vi.fn(async () => { throw { kind, message: kind }; }),
      });
      const store = createSyncStore(api, () => {});
      store.getState().startSetup();
      store.getState().chooseWebDav();
      await store.getState().openWebDav("https://dav.example/sync", "me", "wrong");
      expect(store.getState().setup).toMatchObject({ type: "webdav", busy: false, error: kind });
    }
  });

  it("refuses an address that is not http or https before asking the server", async () => {
    const { api } = fakeApi();
    const store = createSyncStore(api, () => {});
    store.getState().startSetup();
    store.getState().chooseWebDav();
    await store.getState().openWebDav("dav.example/sync", "me", "pw");
    expect(store.getState().setup).toMatchObject({ type: "webdav", error: "invalidUrl" });
    expect(api.previewSyncTarget).not.toHaveBeenCalled();
  });

  it("takes a new password after the target refused the old one", async () => {
    const { api } = fakeApi();
    const store = createSyncStore(api, () => {});
    store.getState().startPassword();
    expect(store.getState().setup).toEqual({ type: "password", busy: false, error: null });
    expect(await store.getState().setPassword("new password")).toBe(true);
    expect(api.setSyncPassword).toHaveBeenCalledWith("new password");
    expect(store.getState().setup).toEqual({ type: "idle" });
  });
});

describe("WebDAV addresses", () => {
  it("accepts http and https URLs with a host and nothing secret in them", () => {
    expect(webDavUrlProblem("https://dav.example/remote.php/dav/files/me")).toBeNull();
    expect(webDavUrlProblem("http://nas.lan:8080/sync/")).toBeNull();
    for (const url of ["", "dav.example/sync", "ftp://dav.example/", "https://me:pw@dav.example/sync"]) {
      expect(webDavUrlProblem(url)).toBe("invalidUrl");
    }
  });
});
