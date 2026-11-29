import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { hostsStore } from "@/features/hosts/hostsStore";
import { settingsPageSections } from "@/features/settings/sections";
import { startI18n } from "@/i18n";
import { dragFileOut, stageDragOut, type FileEntry, type Listing } from "@/lib/ipc/files";
import * as hostsIpc from "@/lib/ipc/hosts";
import { pickOpenPath } from "@/lib/ipc/system";
import { getSetting, localStorageBackend, openSettings, setSetting, startSettings } from "@/lib/storage";
import { FileBrowser, type FileExchange } from "./FileBrowser";
import { PermissionsDialog } from "./FileOperationDialogs";
import { createFileBrowserStore, type FilesApi } from "./fileBrowserStore";
import { fileCompare, type ComparePlace } from "./file-compare";
import { filesSetting } from "./file-prefs";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import { recentDirectoriesSetting } from "./recent-directories";
import type { FileTerminal } from "./terminalPaths";
import type { TransferHost } from "@/lib/ipc/transfers";
import { dragOutStaging } from "./drag-out-staging";

vi.mock("@/lib/ipc/files", async (original) => ({
  ...(await original<typeof import("@/lib/ipc/files")>()),
  cancelFileDragExit: vi.fn(() => Promise.resolve()),
  dragFileOut: vi.fn(() => Promise.resolve(false)),
  stageDragOut: vi.fn(() => Promise.resolve({ id: 1, transfers: [] })),
}));

vi.mock("@/lib/ipc/hosts", async (original) => ({
  ...(await original<typeof import("@/lib/ipc/hosts")>()),
  addBookmark: vi.fn((_hostId: string, path: string) => Promise.resolve({ path })),
  deleteBookmark: vi.fn(() => Promise.resolve()),
  renameBookmark: vi.fn((_hostId: string, path: string, name: string) => Promise.resolve({ path, name })),
}));

vi.mock("@/lib/ipc/system", async (original) => ({
  ...(await original<typeof import("@/lib/ipc/system")>()),
  pickOpenPath: vi.fn<typeof pickOpenPath>(),
}));

const entry = (name: string, kind: FileEntry["kind"] = "file"): FileEntry => ({
  name,
  kind,
  size: 2048,
  modified: 1_704_164_645,
  permissions: 0o644,
  linkTarget: null,
});

const listings: Record<string, Listing> = {
  "/": { path: "/", entries: [entry("big", "dir")] },
  "/big": {
    path: "/big",
    entries: [entry("sub", "dir"), ...Array.from({ length: 10_000 }, (_, i) => entry(`f${String(i).padStart(5, "0")}`))],
  },
  "/big/sub": { path: "/big/sub", entries: [entry("inner.txt")] },
  "/archive": { path: "/archive", entries: [entry("a.txt"), entry("b.zip")] },
  "/formats": { path: "/formats", entries: [entry("a.txt"), entry("app.log.gz"), entry("logs.tar.xz")] },
  "/counts": { path: "/counts", entries: [entry(".env"), entry("a.txt"), entry("b.txt")] },
  "/move": { path: "/move", entries: [entry("sub", "dir"), entry("a.txt"), entry("b.txt"), entry("c.txt")] },
  "/move/sub": { path: "/move/sub", entries: [] },
  "/big/alias ": { path: "/big/sub", entries: [entry(".hidden-match")] },
};

const api: FilesApi = {
  openFiles: vi.fn(() => Promise.resolve(1)),
  listFiles: vi.fn((_id: number, path: string) => {
    const listing = listings[path === "" || path === "~" ? "/big" : path.replace(/^~\//, "/big/")];
    return listing ? Promise.resolve(listing) : Promise.reject({ kind: "notFound", message: "no", details: { path } });
  }),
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
  folderSize: vi.fn(() => Promise.resolve(3072)),
  searchNames: vi.fn(() => Promise.resolve(null)),
  deleteFiles: vi.fn(() => Promise.resolve()),
  chmodFile: vi.fn(() => Promise.resolve()),
  createSymlink: vi.fn(() => Promise.resolve()),
};

let root: Root | null = null;
let container: HTMLDivElement;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  startI18n();
});

afterEach(() => {
  vi.clearAllMocks();
  act(() => root?.unmount());
  setSetting(filesSetting, filesSetting.defaults);
  setSetting(recentDirectoriesSetting, {});
  setSetting(privacyModeSetting, false);
  hostsStore.setState({ tree: { groups: [], hosts: [] } });
  container.remove();
});

async function render({ showSettings, exchange, startPath, enableMove, bookmarkHostId, onNavigate, terminal, files = api, comparePlace, dragOutHost }: {
  files?: FilesApi;
  dragOutHost?: TransferHost;
  comparePlace?: ComparePlace;
  terminal?: FileTerminal;
  showSettings?: boolean;
  exchange?: FileExchange;
  startPath?: string;
  enableMove?: boolean;
  bookmarkHostId?: string;
  onNavigate?(path: string): void;
} = {}) {
  const store = createFileBrowserStore(files, "host", startPath, undefined, undefined, undefined, onNavigate);
  const FilesSection = settingsPageSections.find((section) => section.id === "files")?.Component;
  await store.getState().connect();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <TooltipProvider>
        <FileBrowser store={store} hostName="web-1" exchange={exchange} enableMove={enableMove} bookmarkHostId={bookmarkHostId} terminal={terminal}
          comparePlace={comparePlace} dragOutHost={dragOutHost} />
        {showSettings && FilesSection && <FilesSection />}
      </TooltipProvider>,
    ),
  );
  const rows = () => [...container.querySelectorAll('[role="rowgroup"] [role="row"]')];
  return { store, rows };
}

/** Types into a React-controlled input. */
function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const button = (label: string) =>
  [...(dialog()?.querySelectorAll("button") ?? [])].find((b) => b.textContent === label)!;
const press = (key: string) =>
  container.querySelector('[role="grid"]')!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
const pathButton = (label: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const pathInput = () => container.querySelector<HTMLInputElement>('input[aria-label="Path"]')!;

function seedBookmarkHost() {
  hostsStore.setState({ tree: { groups: [], hosts: [{
    id: "host", name: "web-1", address: "host.test", user: "dev", port: 22,
    auth: { type: "auto" }, groupId: null, jumpHost: null, forwards: [],
    bookmarks: [{ path: "/archive", name: "Backups" }],
  }] } });
}

const bookmarkMenuItem = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  .find((item) => item.textContent?.includes(label));
const openBookmarks = () => act(async () => pathButton("Bookmarks").dispatchEvent(
  new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
));

describe("FileBrowser", () => {
  it("hides the entries a file system cannot do and says which ones", async () => {
    const files: FilesApi = {
      ...api,
      fileCapabilities: vi.fn(() => Promise.resolve({
        rename: false, permissions: false, search: false, archive: false, resume: false, packed: false, environment: false,
      })),
    };
    const { rows, store } = await render({ files, startPath: "/archive", enableMove: true });

    expect(container.querySelector('[role="note"]')?.textContent)
      .toBe("Not available with this server's file access: Rename and move, Permissions, Find by name, Compress and extract, Packed folder transfers, and Environment variables in the path.");
    expect(pathButton("Find by name")).toBeNull();
    expect(pathButton("New folder")).not.toBeNull();

    const archive = rows()[1]!;
    await act(async () => archive.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((item) => item.textContent);
    expect(items).toContain("Copy path");
    expect(items).toContain("Delete…");
    expect(items).not.toContain("Rename");
    expect(items).not.toContain("Permissions…");
    expect(items).not.toContain("Compress…");
    expect(items).not.toContain("Extract…");
    expect(items.some((item) => item?.startsWith("Cut"))).toBe(false);
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

    await act(async () => archive.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await act(async () => press("F2"));
    expect(archive.querySelector("input")).toBeNull();
    expect(store.getState().cut).toBeNull();
  });

  it("says when the server has no SFTP and files move by Limited file access", async () => {
    const files: FilesApi = {
      ...api,
      fileCapabilities: vi.fn(() => Promise.resolve({
        rename: true, permissions: true, search: false, archive: false, resume: false, packed: false, environment: true,
        limited: true,
      })),
    };
    await render({ files, startPath: "/archive" });

    expect(container.querySelector('[role="note"]')?.textContent).toBe(
      "Limited file access: web-1 has no SFTP, so files are listed with ls and copied with scp. " +
      "A stopped transfer starts over, and Remote edit may miss changes made on the server within the same minute. " +
      "Not available with this server's file access: Find by name, Compress and extract, and Packed folder transfers.",
    );
    expect(pathButton("Find by name")).toBeNull();
  });

  it("says nothing about capabilities when every entry works", async () => {
    await render({ startPath: "/archive" });
    expect(container.querySelector('[role="note"]')).toBeNull();
    expect(pathButton("Find by name")).not.toBeNull();
  });

  it("stars the current directory and jumps to another Bookmark through history", async () => {
    seedBookmarkHost();
    const onNavigate = vi.fn();
    const { store } = await render({ bookmarkHostId: "host", onNavigate });
    expect(pathButton("Bookmark this folder")?.getAttribute("aria-pressed")).toBe("false");
    await act(async () => pathButton("Bookmark this folder").click());
    expect(hostsIpc.addBookmark).toHaveBeenCalledWith("host", "/big");
    expect(pathButton("Bookmark this folder").getAttribute("aria-pressed")).toBe("true");

    await openBookmarks();
    const target = bookmarkMenuItem("Backups");
    expect(target).toBeDefined();
    await act(async () => target!.click());
    await act(async () => { await vi.waitFor(() => expect(onNavigate).toHaveBeenCalledWith("/archive")); });
    expect(store.getState().path).toBe("/archive");
    expect(document.activeElement).toBe(container.firstElementChild);
    expect(pathButton("Bookmark this folder").getAttribute("aria-pressed")).toBe("true");

    await act(async () => pathButton("Back").click());
    expect(store.getState().path).toBe("/big");
    await act(async () => pathButton("Bookmark this folder").click());
    expect(hostsIpc.deleteBookmark).toHaveBeenCalledWith("host", "/big");
    expect(pathButton("Bookmark this folder").getAttribute("aria-pressed")).toBe("false");
  });

  it("renames a Bookmark from another directory", async () => {
    seedBookmarkHost();
    await render({ bookmarkHostId: "host" });
    await openBookmarks();
    await act(async () => bookmarkMenuItem("Edit Bookmarks")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    const submenu = [...document.querySelectorAll('[role="menu"]')].at(-1)!;
    await act(async () => submenu.querySelector<HTMLElement>('[role="menuitem"]')!.click());
    await act(async () => {
      // Radix runs the close autofocus callback on the next timer tick.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(dialog()).not.toBeNull();
    const input = dialog()!.querySelector<HTMLInputElement>('input[aria-label="Name (optional)"]')!;
    expect(input.value).toBe("Backups");
    await act(async () => type(input, "Off-site"));
    await act(async () => button("Save").click());
    expect(hostsIpc.renameBookmark).toHaveBeenCalledWith("host", "/archive", "Off-site");
    await openBookmarks();
    const renamed = bookmarkMenuItem("Off-site");
    expect(renamed?.textContent).toBe("Off-site/archive");
    await act(async () => renamed!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  });

  it("keeps Bookmark controls out of a browser whose Host has not been saved", async () => {
    seedBookmarkHost();
    await render({ bookmarkHostId: "temporary-host" });
    expect(pathButton("Bookmark this folder")).toBeNull();
    expect(pathButton("Bookmarks")).toBeNull();
  });

  it("compresses the selection and reports a missing extraction tool in the operation dialog", async () => {
    vi.mocked(api.extractArchive).mockRejectedValueOnce({
      kind: "archiveToolMissing", message: "missing unzip", details: { tool: "unzip" },
    });
    const { rows, store } = await render({ startPath: "/archive" });
    const openMenu = async (row: Element, label: string) => {
      await act(async () => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
      const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        .find((menuItem) => menuItem.textContent === label)!;
      await act(async () => item.click());
    };
    const [first, second] = rows();
    await act(async () => {
      first!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      second!.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    });
    await openMenu(first!, "Compress…");
    const input = dialog()!.querySelector<HTMLInputElement>('input[aria-label="Archive name"]')!;
    await act(async () => type(input, "backup"));
    await act(async () => button("Compress").click());
    expect(api.compressFiles).toHaveBeenCalledExactlyOnceWith(1, "/archive", ["a.txt", "b.zip"], "backup.tar.gz");
    expect(dialog()).toBeNull();

    await act(async () => second!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await openMenu(second!, "Extract…");
    expect(dialog()?.textContent).toContain("a new folder named “b”");
    await act(async () => button("Extract").click());
    expect(api.extractArchive).toHaveBeenCalledExactlyOnceWith(1, "/archive", "b.zip");
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain("unzip is missing");
    expect(store.getState().error).toBeNull();
  });

  it("compresses to zip and disables what the Host has no tool for, saying which", async () => {
    const tools = { tar: true, gzip: true, zip: true, unzip: true, bzip2: true, xz: false, zstd: true, mktemp: true, link: true };
    const { rows } = await render({ startPath: "/formats", files: { ...api, archiveTools: vi.fn(() => Promise.resolve(tools)) } });
    const menuItems = async (row: Element) => {
      await act(async () => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
      return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    };
    const [text, gz, xz] = rows();

    const extractXz = (await menuItems(xz!)).find((item) => item.textContent?.startsWith("Extract…"))!;
    expect(extractXz.getAttribute("aria-disabled")).toBe("true");
    expect(extractXz.textContent).toContain("Needs xz on the server");
    await act(async () => xz!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

    await act(async () => gz!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await act(async () => (await menuItems(gz!)).find((item) => item.textContent === "Extract…")!.click());
    expect(dialog()?.textContent).toContain("a new file named “app.log”");
    await act(async () => button("Cancel").click());

    await act(async () => text!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await act(async () => (await menuItems(text!)).find((item) => item.textContent === "Compress…")!.click());
    const zip = [...dialog()!.querySelectorAll<HTMLElement>('[role="radio"]')].find((radio) => radio.textContent === ".zip")!;
    await act(async () => zip.click());
    expect(zip.getAttribute("aria-checked")).toBe("true");
    await act(async () => type(dialog()!.querySelector<HTMLInputElement>('input[aria-label="Archive name"]')!, "backup"));
    await act(async () => button("Compress").click());
    expect(api.compressFiles).toHaveBeenCalledExactlyOnceWith(1, "/formats", ["a.txt"], "backup.zip");
  });

  it("offers only the archive formats the Host can make", async () => {
    const tools = { tar: true, gzip: true, zip: false, unzip: true, bzip2: true, xz: true, zstd: true, mktemp: true, link: true };
    const { rows } = await render({ startPath: "/formats", files: { ...api, archiveTools: vi.fn(() => Promise.resolve(tools)) } });
    const [text] = rows();
    await act(async () => text!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    const compress = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === "Compress…")!;
    await act(async () => compress.click());
    const zip = [...dialog()!.querySelectorAll<HTMLElement>('[role="radio"]')].find((radio) => radio.textContent === ".zip")!;
    expect(zip.hasAttribute("disabled")).toBe(true);
    expect(dialog()?.textContent).toContain("Needs zip on the server");
  });

  it("creates a symbolic link to a row, its target and name filled in and editable", async () => {
    const { rows } = await render({ startPath: "/archive" });
    const [first] = rows();
    await act(async () => first!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((menuItem) => menuItem.textContent === "New symbolic link…")!;
    await act(async () => item.click());
    const [name, target] = [...dialog()!.querySelectorAll<HTMLInputElement>("input")];
    expect([name!.value, target!.value]).toEqual(["a.txt-link", "/archive/a.txt"]);
    await act(async () => type(target!, "a.txt"));
    await act(async () => button("Create").click());
    expect(api.createSymlink).toHaveBeenCalledExactlyOnceWith(1, "a.txt", "/archive/a.txt-link");
    expect(dialog()).toBeNull();
  });

  it("searches beneath the current path and reveals a hidden result in its canonical parent", async () => {
    vi.mocked(api.searchNames).mockResolvedValueOnce({
      matches: [{ parent: "/big/alias ", name: ".hidden-match" }],
      visited: 1_000,
      limitReached: true,
      skippedDirectories: false,
    });
    const { store, rows } = await render();
    await act(async () => pathButton("Find by name").click());
    const query = container.querySelector<HTMLInputElement>('input[aria-label="File or folder name"]')!;
    expect(document.activeElement).toBe(query);
    const form = query.form!;
    await act(async () => {
      type(query, "hidden");
      form.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
    });
    expect(api.searchNames).toHaveBeenCalledExactlyOnceWith(1, "/big", "hidden", "substring", expect.any(AbortSignal));
    expect(container.textContent).toContain("Search stopped after checking 1,000 entries.");

    const result = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes(".hidden-match"))!;
    await act(async () => result.click());
    expect(api.listFiles).toHaveBeenLastCalledWith(1, "/big/alias ");
    expect(store.getState().path).toBe("/big/sub");
    expect(store.getState().selection).toEqual(new Set([".hidden-match"]));
    expect(rows().find((row) => row.textContent?.includes(".hidden-match"))?.getAttribute("aria-selected")).toBe("true");
  });

  it("cancels a wildcard search and ignores results arriving after cancellation", async () => {
    let finish!: () => void;
    const { rows } = await render({ startPath: "/move" });
    vi.mocked(api.searchNames).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ matches: [{ parent: "/move", name: "late.txt" }], visited: 1, limitReached: false, skippedDirectories: false });
    }));
    expect(rows().length).toBeGreaterThan(0);
    await act(async () => pathButton("Find by name").click());
    const query = container.querySelector<HTMLInputElement>('input[aria-label="File or folder name"]')!;
    const mode = container.querySelector<HTMLSelectElement>('select[aria-label="Match name by"]')!;
    await act(async () => {
      mode.value = "wildcard";
      mode.dispatchEvent(new Event("change", { bubbles: true }));
      type(query, "*.txt");
    });
    await act(async () => query.form!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true })));
    const [id, path, name, kind, signal] = vi.mocked(api.searchNames).mock.calls[0]!;
    expect([id, path, name, kind]).toEqual([1, "/move", "*.txt", "wildcard"]);
    const cancel = [...container.querySelectorAll("button")].find((button) => button.textContent === "Cancel search")!;
    await act(async () => cancel.click());
    expect(signal.aborted).toBe(true);
    await act(async () => finish());
    expect(container.textContent).toContain("Search cancelled.");
    expect(container.textContent).not.toContain("late.txt");
  });

  it("calculates a folder on demand and shows the result in its Size cell until leaving the directory", async () => {
    const { rows, store } = await render({ startPath: "/move" });
    const sizeCell = () => rows()[0]!.querySelectorAll('[role="gridcell"]')[1]!;
    expect(sizeCell().textContent).toBe("");
    expect(api.folderSize).not.toHaveBeenCalled();

    await act(async () => rows()[0]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    const calculate = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((item) => item.textContent === "Calculate folder size")!;
    await act(async () => calculate.click());
    expect(api.folderSize).toHaveBeenCalledExactlyOnceWith(1, "/move/sub", expect.any(AbortSignal));
    expect(sizeCell().textContent).toBe("3 KiB");

    await act(async () => store.getState().navigate("/move/sub"));
    await act(async () => store.getState().goBack());
    expect(sizeCell().textContent).toBe("");
  });

  it("cancels the active folder scan and ignores a result that arrives afterwards", async () => {
    let finish!: (bytes: number) => void;
    vi.mocked(api.folderSize).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const { rows } = await render({ startPath: "/move" });
    const sizeCell = rows()[0]!.querySelectorAll('[role="gridcell"]')[1]!;

    await act(async () => rows()[0]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    const calculate = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((item) => item.textContent === "Calculate folder size")!;
    await act(async () => calculate.click());

    const signal = vi.mocked(api.folderSize).mock.calls[0]![2];
    const cancel = sizeCell.querySelector<HTMLButtonElement>('button[aria-label="Cancel folder size calculation for sub"]')!;
    expect(signal.aborted).toBe(false);
    await act(async () => cancel.click());
    expect(signal.aborted).toBe(true);
    await act(async () => finish(3072));
    expect(sizeCell.textContent).toBe("");
  });

  it("renders only a window of a 10,000-entry folder, folders first", async () => {
    const { rows } = await render();

    const grid = container.querySelector('[role="grid"]')!;
    expect(grid.getAttribute("aria-rowcount")).toBe("10002");
    expect(rows().length).toBeLessThan(50);
    expect(rows()[0]!.textContent).toContain("sub");
    expect(rows()[1]!.textContent).toContain("f00000");
    expect(rows()[1]!.textContent).toContain("2 KiB");
    expect(container.querySelector('[role="status"]')!.textContent).toContain("10,001 items");
  });

  it("selects on click and opens a folder on double-click", async () => {
    const { store, rows } = await render();

    act(() => rows()[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect([...store.getState().selection]).toEqual(["f00000"]);
    expect(rows()[1]!.getAttribute("aria-selected")).toBe("true");

    await act(async () => rows()[0]!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(store.getState().path).toBe("/big/sub");
    expect(rows().map((r) => r.textContent)).toEqual([expect.stringContaining("inner.txt")]);
  });

  it("opens a directory by clicking its breadcrumb", async () => {
    const { store } = await render();
    await act(async () => store.getState().navigate("/big/sub"));

    const crumb = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('nav[aria-label="Path"] button')]
      .find((candidate) => candidate.textContent === label)!;
    expect(crumb("sub").getAttribute("aria-current")).toBe("location");
    await act(async () => crumb("big").click());
    expect(store.getState().path).toBe("/big");
    await act(async () => crumb("/").click());
    expect(store.getState().path).toBe("/");
  });

  it("edits the path on demand and shows why a typed path cannot be opened", async () => {
    const { store } = await render();
    const submit = (value: string) => act(async () => {
      const input = pathInput();
      type(input, value);
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });

    expect(pathInput()).toBeNull();
    act(() => pathButton("Edit path").click());
    expect(pathInput().value).toBe("/big");
    expect(document.activeElement).toBe(pathInput());
    await submit("/missing");

    expect(store.getState().path).toBe("/big");
    expect(container.querySelector('[role="alert"]')!.textContent).toBe("No such folder: /missing");
    await submit("~/sub");
    expect(store.getState().path).toBe("/big/sub");
    expect(pathInput()).toBeNull();
    act(() => pathButton("Edit path").click());
    await submit("~");
    expect(store.getState().path).toBe("/big");
    act(() => pathButton("Edit path").click());
    await submit("/big/sub");
    expect(store.getState().path).toBe("/big/sub");
  });

  it("uses history buttons and keeps history shortcuts within the focused File panel", async () => {
    const { store } = await render();
    expect(pathButton("Back").disabled).toBe(true);
    await act(async () => store.getState().navigate("/big/sub"));
    await act(async () => store.getState().navigate("/"));
    await act(async () => pathButton("Back").click());
    expect(store.getState().path).toBe("/big/sub");
    await act(async () => pathButton("Forward").click());
    expect(store.getState().path).toBe("/");

    const historyKey = (target: Element, key = "ArrowLeft") => target.dispatchEvent(new KeyboardEvent("keydown", {
      key, code: key, altKey: true, bubbles: true, cancelable: true,
    }));
    const terminal = document.createElement("textarea");
    terminal.className = "xterm";
    container.append(terminal);
    act(() => terminal.focus());
    expect(historyKey(terminal)).toBe(true);
    expect(store.getState().path).toBe("/");

    act(() => pathButton("Edit path").click());
    expect(historyKey(pathInput())).toBe(true);
    expect(store.getState().path).toBe("/");
    act(() => container.querySelector<HTMLElement>('[role="grid"]')!.focus());
    await act(async () => expect(historyKey(document.activeElement!)).toBe(false));
    expect(store.getState().path).toBe("/big/sub");
    await act(async () => expect(historyKey(document.activeElement!)).toBe(false));
    expect(store.getState().path).toBe("/big");
    await act(async () => expect(historyKey(document.activeElement!, "ArrowRight")).toBe(false));
    expect(store.getState().path).toBe("/big/sub");
  });

  it("cuts and pastes from the focused file list, reporting each failed entry", async () => {
    const { store, rows } = await render({ startPath: "/counts", enableMove: true });
    const key = (target: Element, letter: string) => target.dispatchEvent(new KeyboardEvent("keydown", {
      key: letter.toLowerCase(), code: `Key${letter}`, ctrlKey: true, bubbles: true, cancelable: true,
    }));
    const click = (row: Element, ctrlKey = false) => row.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey }));
    act(() => {
      click(rows()[0]!);
      click(rows()[1]!, true);
      pathButton("Edit path").click();
    });
    expect(key(pathInput(), "X")).toBe(true);
    expect(store.getState().cut).toBeNull();

    const grid = container.querySelector<HTMLElement>('[role="grid"]')!;
    act(() => grid.focus());
    act(() => expect(key(grid, "X")).toBe(false));
    expect(store.getState().cut?.names).toEqual(["a.txt", "b.txt"]);

    await act(async () => store.getState().navigate("/big/sub"));
    vi.mocked(api.renameFile)
      .mockRejectedValueOnce({ kind: "alreadyExists", message: "exists", details: { path: "/big/sub/a.txt" } })
      .mockRejectedValueOnce({ kind: "permissionDenied", message: "denied", details: { path: "/counts/b.txt" } });
    await act(async () => expect(key(container.querySelector('[role="grid"]')!, "V")).toBe(false));
    expect(dialog()?.textContent).toContain("a.txtAlready exists: /big/sub/a.txt");
    expect(dialog()?.textContent).toContain("b.txtPermission denied: /counts/b.txt");
    expect(store.getState().error).toBeNull();
  });

  it("moves dragged selections into folders and ignores a drop on a file", async () => {
    const { rows } = await render({ startPath: "/move", enableMove: true });
    const [folder, a, b, c] = rows();
    const pointer = (target: EventTarget, type: string, y: number) => {
      target.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 1, clientX: 10, clientY: y,
      }));
    };
    rows().forEach((row, index) => { row.getBoundingClientRect = () => new DOMRect(0, index * 26, 100, 26); });
    act(() => {
      a!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      b!.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    });
    const dragFromA = async (target: Element, y: number) => {
      act(() => pointer(a!, "pointerdown", 36));
      act(() => pointer(document, "pointermove", 46));
      act(() => pointer(target, "pointermove", y));
      await act(async () => pointer(target, "pointerup", y));
    };

    await dragFromA(c!, 85);
    expect(api.renameFile).not.toHaveBeenCalled();
    await dragFromA(folder!, 10);
    expect(vi.mocked(api.renameFile).mock.calls).toEqual([
      [1, "/move/a.txt", "/move/sub/a.txt"],
      [1, "/move/b.txt", "/move/sub/b.txt"],
    ]);
  });

  it("hands one file to the OS only when the pointer leaves the window", async () => {
    const { rows } = await render({ startPath: "/move", enableMove: true });
    const [folder, file] = rows();
    rows().forEach((row, index) => { row.getBoundingClientRect = () => new DOMRect(0, index * 26, 100, 26); });
    const pointer = (target: EventTarget, type: string, x: number, y: number) => target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true, cancelable: true, button: 0, buttons: type === "pointerup" ? 0 : 1,
        pointerType: "mouse", isPrimary: true, pointerId: 1, clientX: x, clientY: y,
      }),
    );
    vi.useFakeTimers();
    vi.stubGlobal("__sshastraFilePromises", true);
    let startNativeDrag: () => void = () => {};
    let finishDrag: (copied: boolean) => void = () => {};
    vi.mocked(dragFileOut).mockImplementationOnce((_file, _gesture, onStart) => {
      startNativeDrag = onStart;
      return new Promise((resolve) => { finishDrag = resolve; });
    });
    try {
      act(() => pointer(file!, "pointerdown", 10, 36));
      act(() => pointer(document, "pointermove", 10, 46));
      act(() => pointer(folder!, "pointermove", 10, 10));
      expect(dragFileOut).toHaveBeenCalledExactlyOnceWith({
        id: 1, directory: "/move", name: "a.txt", size: 2048, modified: 1_704_164_645,
      }, expect.any(Number), expect.any(Function));

      // WebKit can stop delivering pointer moves at the Window boundary.
      await act(async () => startNativeDrag());
      await act(async () => pointer(folder!, "pointerup", 10, 10));
      expect(api.renameFile).not.toHaveBeenCalled();
      await act(async () => finishDrag(false));
    } finally {
      // The dnd-kit sensor deliberately keeps its click listener for one turn after cancellation.
      act(() => vi.advanceTimersByTime(50));
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("downloads a selection released outside the Window into a staging folder to drag out", async () => {
    const host = { id: "host", name: "web-1" };
    const { rows } = await render({ startPath: "/move", enableMove: true, dragOutHost: host });
    const [folder, a] = rows();
    rows().forEach((row, index) => { row.getBoundingClientRect = () => new DOMRect(0, index * 26, 100, 26); });
    const pointer = (target: EventTarget, type: string, x: number, y: number) => target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true, cancelable: true, button: 0, buttons: type === "pointerup" ? 0 : 1,
        pointerType: "mouse", isPrimary: true, pointerId: 1, clientX: x, clientY: y,
      }),
    );
    act(() => {
      folder!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      a!.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    });
    vi.stubGlobal("isTauri", true);
    try {
      // Released inside the Window: nothing is staged.
      act(() => pointer(a!, "pointerdown", 10, 36));
      act(() => pointer(document, "pointermove", 10, 46));
      await act(async () => pointer(document, "pointerup", 10, 200));
      expect(stageDragOut).not.toHaveBeenCalled();

      act(() => pointer(a!, "pointerdown", 10, 36));
      act(() => pointer(document, "pointermove", 10, 46));
      act(() => pointer(document, "pointermove", -40, 46));
      await act(async () => pointer(document, "pointerup", -40, 46));
      expect(stageDragOut).toHaveBeenCalledExactlyOnceWith(host, ["/move/sub", "/move/a.txt"]);
      expect(dragOutStaging.getState().items.map(({ name, count }) => ({ name, count }))).toEqual([{ name: "sub", count: 2 }]);
      expect(api.renameFile).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      // The dnd-kit sensor keeps its click listener for one turn after a drag.
      await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    }
  });

  it("offers Cut on a row and Paste in an empty destination's context menu", async () => {
    const { rows } = await render({ startPath: "/move", enableMove: true });
    const openMenu = (target: Element) => act(async () => {
      target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    });
    const menuItem = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((item) => item.textContent?.startsWith(label))!;
    await openMenu(rows()[1]!);
    await act(async () => menuItem("Cut").click());
    // The closed Radix menu restores focus on the next timer tick.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    await act(async () => rows()[0]!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    await openMenu(container.querySelector('[role="grid"]')!);
    await act(async () => menuItem("Paste").click());

    expect(api.renameFile).toHaveBeenCalledExactlyOnceWith(1, "/move/a.txt", "/move/sub/a.txt");
  });

  it("asks before deleting, saying how many entries will go", async () => {
    const { rows } = await render();
    act(() => rows()[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true })));

    await act(async () => press("Delete"));

    expect(api.countFiles).toHaveBeenCalledWith(1, ["/big/sub"]);
    expect(dialog()!.textContent).toContain("2 items will be deleted");
    await act(async () => button("Delete").click());
    expect(api.deleteFiles).toHaveBeenCalledWith(1, ["/big/sub"]);
    expect(dialog()).toBeNull();
  });

  it("edits the focused name in its row with F2 and discards changes with Escape", async () => {
    const { rows } = await render();
    const row = rows()[1]!;
    act(() => row.dispatchEvent(new MouseEvent("click", { bubbles: true })));

    act(() => press("F2"));

    expect(dialog()).toBeNull();
    const input = row.querySelector("input")!;
    expect(input.value).toBe("f00000");
    expect(document.activeElement).toBe(input);

    act(() => type(input, "changed"));
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

    expect(row.querySelector("input")).toBeNull();
    expect(row.textContent).toContain("f00000");
    expect(api.renameFile).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(container.querySelector('[role="grid"]'));
  });

  it("focuses the same inline editor from the row menu", async () => {
    const { rows } = await render({ startPath: "/counts" });
    const row = rows()[0]!;
    await act(async () => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    const rename = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((item) => item.textContent === "Rename")!;

    await act(async () => rename.click());

    // Radix releases the menu's focus scope after unmounting it.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(row.querySelector("input") === document.activeElement).toBe(true);
  });

  it("submits an inline rename with Enter and keeps a refused name editable", async () => {
    vi.mocked(api.renameFile).mockRejectedValueOnce({
      kind: "alreadyExists", message: "exists", details: { path: "/counts/taken.txt" },
    });
    const { rows } = await render({ startPath: "/counts" });
    act(() => rows()[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    act(() => press("F2"));
    const input = rows()[0]!.querySelector("input")!;
    const enter = () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    act(() => type(input, "b.txt"));
    await act(async () => enter());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("“b.txt” already exists");
    expect(api.renameFile).not.toHaveBeenCalled();

    act(() => type(input, "taken.txt"));
    await act(async () => enter());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("/counts/taken.txt");
    expect(document.activeElement).toBe(input);

    act(() => type(input, "renamed.txt"));
    vi.mocked(api.listFiles).mockResolvedValueOnce({
      path: "/counts", entries: [entry(".env"), entry("b.txt"), entry("renamed.txt")],
    });
    await act(async () => enter());
    expect(container.querySelector('[role="grid"] input')).toBeNull();
    const renamed = rows().find((row) => row.textContent?.includes("renamed.txt"));
    expect(renamed?.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("creates an empty file from the path bar in the directory shown", async () => {
    const { rows } = await render({ startPath: "/counts" });
    act(() => pathButton("New file").click());
    const input = dialog()!.querySelector("input")!;
    expect(input.value).toBe("");

    act(() => type(input, "empty.txt"));
    vi.mocked(api.listFiles).mockResolvedValueOnce({
      path: "/counts", entries: [...listings["/counts"]!.entries, { ...entry("empty.txt"), size: 0 }],
    });
    await act(async () => input.form!.requestSubmit());

    expect(api.createEmptyFile).toHaveBeenCalledWith(1, "/counts/empty.txt");
    expect(dialog()).toBeNull();
    expect(rows().some((row) => row.textContent?.includes("empty.txt"))).toBe(true);
  });

  it("keeps the dialog open with a readable reason when the server refuses", async () => {
    vi.mocked(api.createDir).mockRejectedValueOnce({
      kind: "permissionDenied",
      message: "permission denied",
      details: { path: "/big/new" },
    });
    await render();

    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="New folder"]')!.click());
    act(() => type(dialog()!.querySelector("input")!, "new"));
    await act(async () => dialog()!.querySelector("form")!.requestSubmit());

    expect(dialog()!.querySelector('[role="alert"]')!.textContent).toBe("Permission denied: /big/new");
  });

  it("sorts by a column when its header is clicked", async () => {
    const { rows } = await render();
    const nameHeader = [...container.querySelectorAll<HTMLButtonElement>('[role="columnheader"] button')][0]!;

    act(() => nameHeader.click());

    expect(nameHeader.parentElement!.getAttribute("aria-sort")).toBe("descending");
    expect(rows()[1]!.textContent).toContain("f09999");
  });

  it("updates both optional columns from Settings and restores their saved visibility", async () => {
    const backend = localStorageBackend(window.localStorage, "test.files.settings");
    await backend.save("files", { showHidden: true, sort: { key: "permissions", direction: "desc" } });
    await startSettings(backend);
    const { rows } = await render({ showSettings: true });
    const headers = () => [...container.querySelectorAll('[role="columnheader"]')].map((cell) => cell.textContent);
    const choose = (label: string, option: string) => [...container.querySelectorAll<HTMLButtonElement>(
      `[role="radiogroup"][aria-label="${label}"] [role="radio"]`,
    )].find((button) => button.textContent === option)!.click();

    expect(headers()).toEqual(["Name", "Size", "Modified"]);
    expect(container.querySelector('[role="columnheader"][aria-sort="ascending"]')?.textContent).toBe("Name");
    act(() => choose("Show permissions column", "On"));
    expect(headers()).toEqual(["Name", "Size", "Modified", "Permissions"]);
    expect(container.querySelector('[role="columnheader"][aria-sort="descending"]')?.textContent).toBe("Permissions");
    expect(rows()[1]!.textContent).toContain("-rw-r--r--");
    await act(async () => choose("Show modified column", "Off"));
    expect(headers()).toEqual(["Name", "Size", "Permissions"]);
    expect(rows()[1]!.querySelectorAll('[role="gridcell"]')).toHaveLength(3);

    const reopened = await openSettings(backend);
    expect(reopened.get(filesSetting)).toEqual({
      showHidden: true,
      sort: { key: "permissions", direction: "desc" },
      showModified: false,
      showPermissions: true,
      terminalFollowsFilePanel: false,
      remoteEditApplication: null,
      typeApplications: [],
    });
  });

  it("starts with Terminal following off and explains when Shell integration is disabled", async () => {
    const backend = localStorageBackend(window.localStorage, "test.files.follow");
    await backend.save("terminal", { shellIntegration: false });
    await startSettings(backend);
    await render({ showSettings: true });

    const group = container.querySelector('[role="radiogroup"][aria-label="Terminal follows File panel"]')!;
    expect(group.querySelector('[aria-checked="true"]')?.textContent).toBe("Off");
    expect(group.parentElement?.parentElement?.textContent).toContain("Shell integration is off.");

    await act(async () => group.querySelector<HTMLButtonElement>('[data-value="on"]')!.click());
    expect((await openSettings(backend)).get(filesSetting).terminalFollowsFilePanel).toBe(true);
  });

  it("saves the picked editor, keeps it when the picker is canceled, and restores the system default", async () => {
    const backend = localStorageBackend(window.localStorage, "test.files.editor");
    await backend.save("files", { showHidden: true });
    await startSettings(backend);
    await render({ showSettings: true });

    const app = "/Applications/An Editor.app";
    vi.mocked(pickOpenPath).mockResolvedValueOnce(app).mockResolvedValueOnce(null);
    const click = (label: string) => act(async () => {
      const control = [...container.querySelectorAll("button")].find((button) => button.textContent === label);
      expect(control).toBeDefined();
      control!.click();
    });

    expect(container.textContent).toContain("System default");
    await click("Choose application…");
    expect(container.textContent).toContain(app);
    expect((await openSettings(backend)).get(filesSetting)).toMatchObject({ showHidden: true, remoteEditApplication: app });

    await click("Choose application…");
    expect((await openSettings(backend)).get(filesSetting)).toMatchObject({ remoteEditApplication: app });

    await click("Use system default");
    expect(container.textContent).toContain("System default");
    expect((await openSettings(backend)).get(filesSetting)).toMatchObject({ showHidden: true, remoteEditApplication: null });
  });

  it("opens a remote file with a chosen application and can always open its type with it", async () => {
    const { rows } = await render({ startPath: "/archive" });
    const app = "/Applications/Writer.app";
    vi.mocked(pickOpenPath).mockResolvedValueOnce(app);
    const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemcheckbox"]')];
    const item = (label: string) => items().find((element) => element.textContent === label);
    const openWith = async () => {
      await act(async () => rows()[0]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
      await act(async () => item("Open with")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    };

    await openWith();
    expect(items().map((element) => element.textContent)).toEqual(expect.arrayContaining([
      "System default", "Choose application…", "Always open .txt files with it",
    ]));
    await act(async () => item("Always open .txt files with it")!.click());
    expect(item("Always open .txt files with it")?.getAttribute("aria-checked")).toBe("true");
    await act(async () => item("Choose application…")!.click());

    expect(getSetting(filesSetting).typeApplications).toEqual([{ type: "txt", application: app }]);
    expect(api.openRemoteEdit).toHaveBeenLastCalledWith("host", "/archive/a.txt", expect.any(Function), {
      allowBinary: false, application: app,
    });

    await openWith();
    await act(async () => item("System default")!.click());
    expect(api.openRemoteEdit).toHaveBeenLastCalledWith("host", "/archive/a.txt", expect.any(Function), {
      allowBinary: false, application: null,
    });
    expect(getSetting(filesSetting).typeApplications).toEqual([{ type: "txt", application: app }]);

    await openWith();
    expect(item("Writer")).toBeDefined();
    await act(async () => item("Open .txt files with the default application")!.click());
    expect(getSetting(filesSetting).typeApplications).toEqual([]);
  });

  it("lists, changes, removes and adds applications by file type in Settings", async () => {
    setSetting(filesSetting, {
      ...filesSetting.defaults,
      typeApplications: [{ type: "md", application: "/Applications/Writer.app" }, { type: "png", application: null }],
    });
    await render({ showSettings: true });
    const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((control) => control.getAttribute("aria-label") === label || control.textContent === label);
    const list = () => [...container.querySelectorAll('[aria-label="Applications by file type"] li')]
      .map((item) => item.textContent);

    expect(list()).toEqual([expect.stringContaining(".mdWriter"), expect.stringContaining(".pngSystem default")]);

    await act(async () => button("Remove .png")!.click());
    expect(getSetting(filesSetting).typeApplications).toEqual([{ type: "md", application: "/Applications/Writer.app" }]);

    vi.mocked(pickOpenPath).mockResolvedValueOnce("/Applications/Other.app");
    await act(async () => button("Change the application for .md files")!.click());
    expect(getSetting(filesSetting).typeApplications).toEqual([{ type: "md", application: "/Applications/Other.app" }]);

    const typeInput = container.querySelector<HTMLInputElement>('input[aria-label="File type"]')!;
    const add = () => [...container.querySelectorAll<HTMLButtonElement>("button")]
      .filter((control) => control.textContent === "Choose application…").at(-1)!;
    act(() => type(typeInput, "a b"));
    await act(async () => add().click());
    expect(container.textContent).toContain("Enter a file name extension without spaces, dots or slashes.");
    expect(pickOpenPath).toHaveBeenCalledTimes(1);

    vi.mocked(pickOpenPath).mockResolvedValueOnce("/Applications/Viewer.app");
    act(() => type(typeInput, ".LOG"));
    await act(async () => add().click());
    expect(getSetting(filesSetting).typeApplications).toEqual([
      { type: "md", application: "/Applications/Other.app" },
      { type: "log", application: "/Applications/Viewer.app" },
    ]);
    expect(typeInput.value).toBe("");
  });

  it("counts the displayed entries and visible selection through filtering", async () => {
    const { rows } = await render({ exchange: { side: "local" }, startPath: "/counts" });
    const counts = () => [...container.querySelectorAll('[role="status"] span')].map((span) => span.textContent);
    const select = (name: string, ctrlKey = false) => act(() => rows()
      .find((row) => row.querySelector('[role="gridcell"]')?.textContent === name)!
      .dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey })));
    const filter = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    const showHidden = (value: boolean) => act(() => setSetting(filesSetting, { ...filesSetting.defaults, showHidden: value }));

    expect(counts()).toEqual(["2 items", "0 selected"]);
    showHidden(true);
    expect(counts()).toEqual(["3 items", "0 selected"]);
    select(".env");
    select("a.txt", true);
    expect(counts()).toEqual(["3 items", "2 selected"]);
    showHidden(false);
    expect(counts()).toEqual(["2 items", "1 selected", "1 hidden selection"]);
    act(() => type(filter, "b.txt"));
    expect(counts()).toEqual(["1 item", "1 selected", "1 selected outside the filter", "1 hidden selection"]);
    select("b.txt");
    expect(counts()).toEqual(["1 item", "1 selected"]);
    act(() => type(filter, "missing"));
    expect(counts()).toEqual(["0 items", "1 selected", "1 selected outside the filter"]);
  });
});

describe("PermissionsDialog", () => {
  it("keeps the checkboxes and the octal mode in step, then applies the mode", async () => {
    const onApply = vi.fn(() => Promise.resolve(null));
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() => root!.render(<PermissionsDialog entry={entry("run.sh")} onApply={onApply} onClose={() => {}} />));
    const octal = () => dialog()!.querySelector<HTMLInputElement>('input[aria-label="Octal"]')!;
    const box = (label: string) => dialog()!.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

    expect(octal().value).toBe("644");
    act(() => box("Owner execute").click());
    expect(octal().value).toBe("744");
    act(() => type(octal(), "600"));
    expect(box("Group read").getAttribute("aria-checked")).toBe("false");
    expect(box("Owner write").getAttribute("aria-checked")).toBe("true");

    await act(async () => button("Apply").click());
    expect(onApply).toHaveBeenCalledWith({ mode: 0o600, scope: "entry" });
  });

  it("validates numeric IDs and applies directory execute permissions with the requested ownership", async () => {
    const onApply = vi.fn(() => Promise.resolve(null));
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const folder = { ...entry("public", "dir"), uid: 1000, gid: 1000, permissions: 0o750 };
    act(() => root!.render(<PermissionsDialog entry={folder} onApply={onApply} onClose={() => {}} />));
    const owner = () => dialog()!.querySelector<HTMLInputElement>('input[aria-label="Owner ID (UID)"]')!;
    const group = () => dialog()!.querySelector<HTMLInputElement>('input[aria-label="Group ID (GID)"]')!;
    const box = (label: string) => dialog()!.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

    expect(owner().value).toBe("1000");
    expect(group().value).toBe("1000");
    act(() => type(owner(), "-1"));
    expect(button("Apply").disabled).toBe(true);
    act(() => type(owner(), "4294967295"));
    expect(button("Apply").disabled).toBe(true);
    act(() => type(owner(), ""));
    act(() => type(group(), "42"));
    act(() => box("Apply to folder contents").click());
    act(() => box("Only add execute permissions to folders").click());

    await act(async () => button("Apply").click());
    expect(onApply).toHaveBeenCalledWith({ mode: 0o750, gid: 42, scope: "directoriesOnly" });
  });

});

describe("FileBrowser typing and the path bar", () => {
  const grid = () => container.querySelector<HTMLElement>('[role="grid"]')!;
  const key = (key: string, init: KeyboardEventInit = {}, target: Element = grid()) =>
    act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })); });
  const names = (rows: () => Element[]) => rows().map((row) => row.querySelector('[role="gridcell"]')?.textContent);
  const filterField = () => container.querySelector<HTMLInputElement>('input[aria-label="Filter this folder"]');

  it("filters the folder as letters are typed on the list, and Escape clears it", async () => {
    const { rows, store } = await render({ startPath: "/move" });
    act(() => grid().focus());
    expect(filterField()).toBeNull();

    await key("B");
    await key(".");
    expect(store.getState().filter).toBe("B.");
    expect(names(rows)).toEqual(["b.txt"]);
    expect(filterField()?.value).toBe("B.");
    expect(document.activeElement).toBe(grid());

    await key("Backspace");
    expect(store.getState().filter).toBe("B");
    expect(store.getState().path).toBe("/move");
    await key("Escape");
    expect(store.getState().filter).toBe("");
    expect(filterField()).toBeNull();
    expect(names(rows)).toEqual(["sub", "a.txt", "b.txt", "c.txt"]);

    await key("Backspace");
    expect(store.getState().path).toBe("/");
  });

  it("leaves shortcuts, a leading space and the rename field alone", async () => {
    const { rows, store } = await render({ startPath: "/move" });
    act(() => grid().focus());
    await key("c", { metaKey: true, code: "KeyC" });
    await key("c", { ctrlKey: true, code: "KeyC" });
    await key("a", { altKey: true });
    await key(" ");
    expect(store.getState().filter).toBe("");

    act(() => rows()[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await key("F2");
    const input = rows()[1]!.querySelector("input")!;
    await key("x", {}, input);
    expect(store.getState().filter).toBe("");
  });

  it("keeps the selection through the filter and deletes what is selected", async () => {
    const { rows, store } = await render({ startPath: "/move" });
    act(() => rows()[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    act(() => grid().focus());
    await key("c");
    expect(names(rows)).toEqual(["c.txt"]);
    expect([...store.getState().selection]).toEqual(["a.txt"]);

    await act(async () => press("Delete"));
    expect(api.countFiles).toHaveBeenCalledWith(1, ["/move/a.txt"]);
  });

  it("refreshes the folder with F5", async () => {
    await render({ startPath: "/move" });
    act(() => grid().focus());
    const listed = vi.mocked(api.listFiles).mock.calls.length;
    await act(async () => { grid().dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true, cancelable: true })); });
    expect(api.listFiles).toHaveBeenCalledTimes(listed + 1);
    expect(api.listFiles).toHaveBeenLastCalledWith(1, "/move");
  });

  it("expands environment variables typed into the path and names an unset one", async () => {
    const files: FilesApi = {
      ...api,
      environmentVariable: vi.fn((_id: number, name: string) => Promise.resolve(name === "TOP" ? "/big" : null)),
    };
    const { store } = await render({ files, startPath: "/move" });
    const submit = (value: string) => act(async () => {
      const input = pathInput();
      type(input, value);
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });

    act(() => pathButton("Edit path").click());
    await submit("$MISSING/sub");
    expect(container.querySelector('[role="alert"]')!.textContent).toBe("MISSING is not set on web-1.");
    expect(pathInput()).not.toBeNull();
    await submit("${TOP}/sub");
    expect(store.getState().path).toBe("/big/sub");
    expect(pathInput()).toBeNull();
  });

  it("offers the Host's recent directories from the path bar, except in privacy mode", async () => {
    seedBookmarkHost();
    setSetting(recentDirectoriesSetting, { host: [{ path: "/archive", at: 2 }, { path: "/move", at: 1 }] });
    const { store } = await render({ bookmarkHostId: "host" });
    await act(async () => pathButton("Recent directories").dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    ));
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.map((item) => item.textContent)).toEqual(["/archive", "/move"]);
    await act(async () => items[1]!.click());
    await act(async () => { await vi.waitFor(() => expect(store.getState().path).toBe("/move")); });

    act(() => setSetting(privacyModeSetting, true));
    expect(pathButton("Recent directories")).toBeNull();
  });
});


describe("FileBrowser and its Terminal", () => {
  const grid = () => container.querySelector<HTMLElement>('[role="grid"]')!;
  const key = (key: string, init: KeyboardEventInit = {}) =>
    act(() => { grid().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })); });
  const terminal = () => ({ insertPaths: vi.fn(), cd: vi.fn() }) satisfies FileTerminal;
  const openMenu = (target: Element) => act(async () => {
    target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
  });
  const menuItem = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .find((item) => item.textContent?.startsWith(label));

  it("inserts the selected paths with Ctrl+Enter, whatever the filter shows, and opens nothing", async () => {
    const fake = terminal();
    const { rows, store } = await render({ startPath: "/move", terminal: fake });
    act(() => rows()[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    act(() => rows()[2]!.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true })));
    act(() => grid().focus());
    await key("c");
    await key("Enter", { ctrlKey: true, code: "Enter" });

    expect(fake.insertPaths).toHaveBeenCalledExactlyOnceWith(["/move/a.txt", "/move/b.txt"]);
    expect(store.getState().path).toBe("/move");
    expect(api.openRemoteEdit).not.toHaveBeenCalled();
  });

  it("offers Insert path on a row and Go to folder on a folder's row", async () => {
    const fake = terminal();
    const { rows } = await render({ startPath: "/move", terminal: fake });
    await openMenu(rows()[1]!);
    expect(menuItem("Go to folder in Terminal")).toBeUndefined();
    expect(menuItem("Insert path into Terminal")?.textContent).toContain("Ctrl+Enter");
    await act(async () => menuItem("Insert path into Terminal")!.click());
    expect(fake.insertPaths).toHaveBeenCalledExactlyOnceWith(["/move/a.txt"]);

    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    await openMenu(rows()[0]!);
    await act(async () => menuItem("Go to folder in Terminal")!.click());
    expect(fake.cd).toHaveBeenCalledExactlyOnceWith("/move/sub");
  });

  it("takes the Terminal to the folder shown with Ctrl+Alt+Enter or the list's menu", async () => {
    const fake = terminal();
    await render({ startPath: "/move", terminal: fake });
    act(() => grid().focus());
    await key("Enter", { ctrlKey: true, altKey: true, code: "Enter" });
    expect(fake.cd).toHaveBeenCalledExactlyOnceWith("/move");
    expect(fake.insertPaths).not.toHaveBeenCalled();

    await openMenu(grid());
    expect(menuItem("Go to this folder in Terminal")?.textContent).toContain("Ctrl+Alt+Enter");
    await act(async () => menuItem("Go to this folder in Terminal")!.click());
    expect(fake.cd).toHaveBeenCalledTimes(2);
  });

  it("offers no Terminal entries in a browser without a Terminal", async () => {
    const { rows } = await render({ startPath: "/move" });
    await openMenu(rows()[0]!);
    expect(menuItem("Insert path into Terminal")).toBeUndefined();
    expect(menuItem("Go to folder in Terminal")).toBeUndefined();
  });
});

describe("FileBrowser preview", () => {
  const grid = () => container.querySelector<HTMLElement>('[role="grid"]')!;
  const preview = () => container.querySelector<HTMLElement>('section[aria-label="File preview"]');
  const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  const files: FilesApi = {
    ...api,
    readFile: vi.fn((_id: number, path: string) => Promise.resolve(path.endsWith(".zip")
      ? new Uint8Array([0x50, 0x4b, 0, 0])
      : new TextEncoder().encode(`contents of ${path}`))),
  };

  it("opens and closes with Alt+P, showing the selected file's text", async () => {
    const { rows } = await render({ startPath: "/archive", files });
    act(() => rows()[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    act(() => grid().focus());
    act(() => { grid().dispatchEvent(new KeyboardEvent("keydown", { key: "p", code: "KeyP", altKey: true, bubbles: true, cancelable: true })); });
    await settle();
    expect(preview()?.textContent).toContain("contents of /archive/a.txt");
    expect(pathButton("Preview")?.getAttribute("aria-pressed")).toBe("true");

    act(() => rows()[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await settle();
    expect(preview()?.textContent).toContain("binary");
    expect(preview()?.textContent).not.toContain("PK");

    act(() => { grid().dispatchEvent(new KeyboardEvent("keydown", { key: "p", code: "KeyP", altKey: true, bubbles: true, cancelable: true })); });
    expect(preview()).toBeNull();
    expect(pathButton("Preview")?.getAttribute("aria-pressed")).toBe("false");
  });

  it("draws an image from its bytes and releases the URL when another file is shown", async () => {
    listings["/images"] = { path: "/images", entries: [entry("logo.png"), entry("notes.txt")] };
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:logo");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    try {
      const { rows, store } = await render({ startPath: "/images", files });
      store.getState().togglePreview();
      act(() => rows()[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
      await settle();
      expect(preview()?.querySelector("img")?.getAttribute("src")).toBe("blob:logo");
      expect(preview()?.querySelector("img")?.alt).toBe("logo.png");
      expect((create.mock.calls[0]![0] as Blob).type).toBe("image/png");

      act(() => rows()[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
      await settle();
      expect(revoke).toHaveBeenCalledWith("blob:logo");
      expect(preview()?.querySelector("img")).toBeNull();
    } finally {
      create.mockRestore();
      revoke.mockRestore();
      delete listings["/images"];
    }
  });

  it("asks for a file while none is selected, and offers no preview without a way to read files", async () => {
    await render({ startPath: "/archive", files });
    await act(async () => pathButton("Preview").click());
    expect(preview()?.textContent).toContain("Select a file");

    act(() => root?.unmount());
    container.remove();
    await render({ startPath: "/archive" });
    expect(pathButton("Preview")).toBeNull();
  });
});

describe("FileBrowser comparison", () => {
  const place: ComparePlace = { kind: "host", host: { name: "web-1" } };
  const files: FilesApi = {
    ...api,
    readFile: vi.fn((_id: number, path: string) => Promise.resolve(new TextEncoder().encode(`contents of ${path}`))),
  };
  const openMenu = (target: Element) => act(async () => {
    target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
  });
  const menuItem = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .find((item) => item.textContent?.startsWith(label));
  afterEach(() => fileCompare.setState({ marked: null, shown: null }));

  it("compares the two selected files, in list order", async () => {
    const { rows } = await render({ startPath: "/counts", files, comparePlace: place });
    await act(async () => {
      rows()[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      rows()[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    });
    await openMenu(rows()[1]!);
    await act(async () => menuItem("Compare selected files")!.click());

    const shown = fileCompare.getState().shown!;
    expect([shown.left.path, shown.right.path]).toEqual(["/counts/a.txt", "/counts/b.txt"]);
    expect(shown.left).toMatchObject({ name: "a.txt", size: 2048, place });
    await expect(shown.right.read()).resolves.toEqual(new TextEncoder().encode("contents of /counts/b.txt"));
  });

  it("compares a file with one selected for compare before, in another panel too", async () => {
    const { rows } = await render({ startPath: "/counts", files, comparePlace: place });
    await openMenu(rows()[0]!);
    expect(menuItem("Compare with")).toBeUndefined();
    await act(async () => menuItem("Select for compare")!.click());
    await openMenu(rows()[0]!);
    expect(menuItem("Compare with")).toBeUndefined();
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

    act(() => root?.unmount());
    container.remove();
    const local: ComparePlace = { kind: "local" };
    const other = await render({ startPath: "/archive", files, comparePlace: local });
    await openMenu(other.rows()[0]!);
    await act(async () => menuItem("Compare with “a.txt”")!.click());
    const shown = fileCompare.getState().shown!;
    expect([shown.left.path, shown.right.path]).toEqual(["/counts/a.txt", "/archive/a.txt"]);
    expect(shown.right.place).toEqual(local);
  });

  it("offers no comparison on folders or without a way to read files", async () => {
    const { rows } = await render({ startPath: "/move", files, comparePlace: place });
    await openMenu(rows()[0]!);
    expect(menuItem("Select for compare")).toBeUndefined();
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

    act(() => root?.unmount());
    container.remove();
    const unreadable = await render({ startPath: "/counts", comparePlace: place });
    await openMenu(unreadable.rows()[0]!);
    expect(menuItem("Select for compare")).toBeUndefined();
  });
});
