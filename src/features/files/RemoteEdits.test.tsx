import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ToastRegion } from "@/features/toasts/ToastRegion";
import { startI18n } from "@/i18n";
import type { EditEvent } from "@/lib/ipc/edit";
import { createFileBrowserStore, type FilesApi } from "./fileBrowserStore";
import { RemoteEdits } from "./RemoteEdits";

let editEvents: (event: EditEvent) => void = () => {};
let copyEvents: (event: EditEvent) => void = () => {};

const api: FilesApi = {
  openFiles: vi.fn(() => Promise.resolve(1)),
  listFiles: vi.fn(() => Promise.resolve({ path: "/etc", entries: [] })),
  closeFiles: vi.fn(() => Promise.resolve()),
  openRemoteEdit: vi.fn((_host: string, _path: string, onEvent: (event: EditEvent) => void) => {
    editEvents = onEvent;
    return Promise.resolve(3);
  }),
  retryRemoteEdit: vi.fn(() => Promise.resolve()),
  saveRemoteEditWithSudo: vi.fn(() => Promise.resolve()),
  closeRemoteEdit: vi.fn(() => Promise.resolve()),
  overwriteRemoteEdit: vi.fn(() => Promise.resolve()),
  openRemoteEditConflictCopy: vi.fn((_id, _conflictId, onEvent) => {
    copyEvents = onEvent;
    return Promise.resolve(4);
  }),
  createDir: vi.fn(() => Promise.resolve()),
  compressFiles: vi.fn(() => Promise.resolve()),
  extractArchive: vi.fn(() => Promise.resolve()),
  createEmptyFile: vi.fn(() => Promise.resolve()),
  renameFile: vi.fn(() => Promise.resolve()),
  countFiles: vi.fn(() => Promise.resolve(0)),
  folderSize: vi.fn(() => Promise.resolve(0)),
  searchNames: vi.fn(() => Promise.resolve(null)),
  deleteFiles: vi.fn(() => Promise.resolve()),
  chmodFile: vi.fn(() => Promise.resolve()),
};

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

async function render(showToasts = false) {
  const store = createFileBrowserStore(api, "host");
  await store.getState().connect();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <TooltipProvider>
        <RemoteEdits store={store} hostName="web-1" />
        {showToasts && <ToastRegion />}
      </TooltipProvider>,
    ),
  );
  return store;
}

const button = (name: string) =>
  [...container.querySelectorAll("button")].find(
    (b) => b.textContent === name || b.getAttribute("aria-label") === name,
  );

describe("RemoteEdits", () => {
  it("shows nothing while no file is open in the editor", async () => {
    await render();
    expect(container.textContent).toBe("");
  });

  it("reports a failed upload and retries it", async () => {
    const store = await render();
    await act(() => store.getState().open({ name: "app.conf", kind: "file", size: 1, modified: null, permissions: null, linkTarget: null }));
    act(() => editEvents({ state: "uploaded" }));
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Saved to web-1");

    act(() => editEvents({ state: "uploadFailed", reason: "connection lost" }));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Upload failed: connection lost");

    await act(async () => button("Retry")!.click());
    expect(api.retryRemoteEdit).toHaveBeenCalledWith(3);

    act(() => button("Stop editing app.conf")!.click());
    expect(api.closeRemoteEdit).toHaveBeenCalledWith(3);
    expect(container.textContent).toBe("");
  });

  it("offers Save with sudo after a refused upload and shows visudo's output when it rejects the file", async () => {
    const store = await render();
    await act(() => store.getState().open({ name: "admins", kind: "file", size: 1, modified: null, permissions: null, linkTarget: null }));
    act(() => editEvents({ state: "uploadFailed", reason: "connection lost" }));
    expect(button("Save with sudo")).toBeUndefined();

    act(() => editEvents({ state: "uploadFailed", reason: "permission denied: /etc/sudoers.d/admins", kind: "permissionDenied" }));
    await act(async () => button("Save with sudo")!.click());
    expect(api.saveRemoteEditWithSudo).toHaveBeenCalledWith(3, expect.any(Function));

    act(() => editEvents({
      state: "uploadFailed", reason: "the sudoers check failed", kind: "sudoersInvalid", output: ">>> syntax error near line 1 <<<",
    }));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("visudo found errors, so the file was not replaced.");
    expect(container.querySelector("pre")?.textContent).toBe(">>> syntax error near line 1 <<<");
    expect(button("Save with sudo")).toBeDefined();
    expect(button("Retry")).toBeDefined();
  });

  it("announces a fallback to the system application without changing the edit status", async () => {
    const store = await render(true);
    await act(() => store.getState().open({ name: "app.conf", kind: "file", size: 1, modified: null, permissions: null, linkTarget: null }));
    act(() => editEvents({ state: "uploaded" }));
    act(() => editEvents({ state: "applicationFallback" }));

    const notice = "The selected application couldn’t open app.conf. Opened it with the system default.";
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe(notice);
    expect(container.textContent).toContain("Saved to web-1");
    act(() => button(`Dismiss notification: ${notice}`)!.click());
  });

  it("offers all conflict choices and keeps the original edit when cancelled or opened separately", async () => {
    vi.clearAllMocks();
    const store = await render();
    await act(() => store.getState().open({ name: "app.conf", kind: "file", size: 1, modified: null, permissions: null, linkTarget: null }));
    act(() => editEvents({ state: "conflict", conflictId: 1 }));

    const review = () => act(() => button("Review conflict")!.click());
    const choose = (name: string) => act(async () => {
      const dialog = document.body.querySelector('[role="dialog"]')!;
      [...dialog.querySelectorAll("button")].find((b) => b.textContent === name)!.click();
    });

    review();
    await choose("Cancel");
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(api.overwriteRemoteEdit).not.toHaveBeenCalled();
    expect(api.openRemoteEditConflictCopy).not.toHaveBeenCalled();
    expect(api.closeRemoteEdit).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Local changes kept. Uploads paused.");

    review();
    await choose("Open remote version");
    expect(api.openRemoteEditConflictCopy).toHaveBeenCalledWith(3, 1, expect.any(Function), null);
    expect(store.getState().edits.map(({ id }) => id)).toEqual([3, 4]);
    act(() => copyEvents({ state: "uploaded" }));
    expect(container.textContent).toContain("Saved to web-1");
    expect(container.textContent).toContain("Local changes kept. Uploads paused.");

    review();
    await choose("Overwrite remote");
    expect(api.overwriteRemoteEdit).toHaveBeenCalledWith(3, 1);
    act(() => editEvents({ state: "uploaded" }));
    expect(store.getState().edits.map(({ status }) => status)).toEqual(["uploaded", "uploaded"]);
  });
});
