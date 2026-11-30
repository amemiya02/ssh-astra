import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { startI18n } from "@/i18n";
import type { FileEntry } from "@/lib/ipc/files";
import { FilePropertiesDialog } from "./FilePropertiesDialog";
import { createFileBrowserStore, type FilesApi } from "./fileBrowserStore";

const entry = (name: string, kind: FileEntry["kind"], extra: Partial<FileEntry> = {}): FileEntry => ({
  name, kind, size: 2048, modified: 1_704_164_645, permissions: 0o640, uid: 0, gid: 50, linkTarget: null, ...extra,
});

function fakeApi(overrides: Partial<FilesApi> = {}): FilesApi {
  return {
    openFiles: vi.fn(() => Promise.resolve(1)),
    listFiles: vi.fn(() => Promise.resolve({ path: "/srv", entries: [entry("data.bin", "file"), entry("logs", "dir")] })),
    closeFiles: vi.fn(() => Promise.resolve()),
    openRemoteEdit: vi.fn(() => Promise.resolve(1)),
    retryRemoteEdit: vi.fn(() => Promise.resolve()),
    closeRemoteEdit: vi.fn(() => Promise.resolve()),
    overwriteRemoteEdit: vi.fn(() => Promise.resolve()),
    openRemoteEditConflictCopy: vi.fn(() => Promise.resolve(3)),
    createDir: vi.fn(() => Promise.resolve()),
    compressFiles: vi.fn(() => Promise.resolve()),
    extractArchive: vi.fn(() => Promise.resolve()),
    createEmptyFile: vi.fn(() => Promise.resolve()),
    renameFile: vi.fn(() => Promise.resolve()),
    countFiles: vi.fn(() => Promise.resolve(2)),
    folderSize: vi.fn(() => Promise.resolve(3 * 1024 * 1024)),
    searchNames: vi.fn(() => Promise.resolve(null)),
    deleteFiles: vi.fn(() => Promise.resolve()),
    chmodFile: vi.fn(() => Promise.resolve()),
    ...overrides,
  };
}

let root: Root | null = null;
let container: HTMLDivElement;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
});

afterEach(() => {
  act(() => root?.unmount());
  container.remove();
});

async function render(api: FilesApi, shown: FileEntry, onClose = () => {}) {
  const store = createFileBrowserStore(api, "host");
  await store.getState().connect();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(
    <TooltipProvider>
      <FilePropertiesDialog store={store} entry={shown} directory="/srv" onClose={onClose} />
    </TooltipProvider>,
  ));
  const dialog = () => document.querySelector('[role="dialog"]')!;
  const value = (label: string) => {
    const term = [...dialog().querySelectorAll("dt")].find((dt) => dt.textContent === label);
    return term?.nextElementSibling?.textContent ?? null;
  };
  const button = (name: string) => [...dialog().querySelectorAll("button")]
    .find((b) => b.textContent === name || b.getAttribute("aria-label") === name)!;
  return { store, value, button };
}

describe("FilePropertiesDialog", () => {
  it("names the owner and group beside their ids and shows the free space", async () => {
    const fileProperties = vi.fn(() => Promise.resolve({ owner: "root", group: "staff", disk: { total: 8 * 1024 ** 3, available: 2 * 1024 ** 3 } }));
    const { value } = await render(fakeApi({ fileProperties }), entry("data.bin", "file"));
    expect(fileProperties).toHaveBeenCalledWith(1, "/srv/data.bin", 0, 50);
    expect(value("Owner")).toBe("root (0)");
    expect(value("Group")).toBe("staff (50)");
    expect(value("Free space")).toBe("2 GiB free of 8 GiB");
    expect(value("Size")).toBe("2 KiB (2,048 bytes)");
    expect(value("Permissions")).toBe("-rw-r----- (640)");
  });

  it("falls back to the numbers and Unknown when the server cannot say", async () => {
    const fileProperties = vi.fn(() => Promise.resolve({ owner: null, group: null, disk: null }));
    const { value } = await render(fakeApi({ fileProperties }), entry("data.bin", "file", { gid: null }));
    expect(value("Owner")).toBe("0");
    expect(value("Group")).toBe("Unknown");
    expect(value("Free space")).toBe("Unknown");
  });

  it("works out a file's SHA-256 on request and copies it", async () => {
    const sha256 = "0123456789abcdef".repeat(4);
    const fileChecksum = vi.fn(() => Promise.resolve({ sha256, computedBy: "host" as const }));
    const { value, button } = await render(fakeApi({ fileChecksum }), entry("data.bin", "file"));
    await act(async () => button("Calculate").click());
    expect(fileChecksum).toHaveBeenCalledWith(1, "/srv/data.bin", expect.any(AbortSignal));
    expect(value("SHA-256")).toBe(sha256);
    expect(button("Copy SHA-256")).toBeTruthy();
  });

  it("says why a checksum failed and offers it again", async () => {
    const fileChecksum = vi.fn(() => Promise.reject({ kind: "permissionDenied", message: "no", details: { path: "/srv/data.bin" } }));
    const { value, button } = await render(fakeApi({ fileChecksum }), entry("data.bin", "file"));
    await act(async () => button("Calculate").click());
    expect(value("SHA-256")).toContain("Calculate");
    expect(document.querySelector('[role="dialog"] [role="alert"]')).not.toBeNull();
  });

  it("closes once the panel shows another folder, stopping a checksum it started", async () => {
    let signal: AbortSignal | undefined;
    const fileChecksum = vi.fn((_id: number, _path: string, abort: AbortSignal) => {
      signal = abort;
      return new Promise<never>(() => {});
    });
    const listFiles = vi.fn((_id: number, path: string) => Promise.resolve({
      path: path === "/tmp" ? "/tmp" : "/srv", entries: [entry("data.bin", "file")],
    }));
    const onClose = vi.fn();
    const { store, button } = await render(fakeApi({ fileChecksum, listFiles }), entry("data.bin", "file"), onClose);
    await act(async () => button("Calculate").click());
    expect(fileChecksum).toHaveBeenCalledWith(1, "/srv/data.bin", expect.any(AbortSignal));
    await act(async () => store.getState().navigate("/tmp"));
    expect(onClose).toHaveBeenCalled();
    act(() => root?.unmount());
    root = null;
    expect(signal?.aborted).toBe(true);
  });

  it("works out a folder's size on request, and offers no checksum for it", async () => {
    const { value, button, store } = await render(fakeApi({ fileChecksum: vi.fn() }), entry("logs", "dir"));
    expect(value("SHA-256")).toBeNull();
    await act(async () => button("Calculate").click());
    expect(value("Size")).toBe("3 MiB (3,145,728 bytes)");
    expect(store.getState().folderSizes.get("logs")).toEqual({ state: "complete", bytes: 3 * 1024 * 1024 });
  });
});
