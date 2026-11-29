import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { startI18n } from "@/i18n";
import type { AutoUploadReport } from "@/lib/ipc/files";
import { AutoUploadBar } from "./AutoUpload";
import { createFileBrowserStore, type FilesApi } from "./fileBrowserStore";

let report: (report: AutoUploadReport) => void = () => {};

const api: FilesApi = {
  openFiles: vi.fn(() => Promise.resolve(1)),
  listFiles: vi.fn(() => Promise.resolve({ path: "/srv/app", entries: [] })),
  closeFiles: vi.fn(() => Promise.resolve()),
  openRemoteEdit: vi.fn(() => Promise.resolve(3)),
  retryRemoteEdit: vi.fn(() => Promise.resolve()),
  closeRemoteEdit: vi.fn(() => Promise.resolve()),
  overwriteRemoteEdit: vi.fn(() => Promise.resolve()),
  openRemoteEditConflictCopy: vi.fn(() => Promise.resolve(4)),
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
  startAutoUpload: vi.fn((_host, _local, _remote, onReport) => {
    report = onReport;
    return Promise.resolve(8);
  }),
  stopAutoUpload: vi.fn(() => Promise.resolve()),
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

async function render(onRestart = () => {}) {
  const store = createFileBrowserStore(api, "host");
  await store.getState().connect();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <TooltipProvider>
        <AutoUploadBar store={store} ready error={null} onRestart={onRestart} onDismissError={() => {}} />
      </TooltipProvider>,
    ),
  );
  return store;
}

const button = (name: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent === name || b.getAttribute("aria-label") === name);

describe("AutoUploadBar", () => {
  it("shows the folders and counts while on, and Stop turns it off", async () => {
    const store = await render();
    expect(container.textContent).toBe("");
    await act(() => store.getState().startAutoUpload("/Users/me/app", { id: "host", name: "web" }));
    act(() => report({ uploaded: 4, renamed: 1, skippedDeletes: 2 }));
    expect(container.textContent).toContain("/Users/me/app → /srv/app");
    expect(container.textContent).toContain("uploaded 4 · renamed 1 · deletes not copied 2");
    act(() => button("Stop auto-upload")!.click());
    expect(api.stopAutoUpload).toHaveBeenCalledWith(8);
    expect(container.textContent).toBe("");
  });

  it("says why it stopped by itself and offers to turn it on again", async () => {
    const onRestart = vi.fn();
    const store = await render(onRestart);
    await act(() => store.getState().startAutoUpload("/Users/me/app", { id: "host", name: "web" }));
    act(() => store.getState().disconnect());
    expect(container.querySelector("[role=alert]")?.textContent).toBe("Stopped: the Connection dropped.");
    act(() => button("Turn on again")!.click());
    expect(onRestart).toHaveBeenCalled();
  });
});
