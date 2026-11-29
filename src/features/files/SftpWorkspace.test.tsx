import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { startI18n } from "@/i18n";
import { compareFolders, type FileEntry } from "@/lib/ipc/files";
import type { Host } from "@/lib/ipc/hosts";
import { fileCompare } from "./file-compare";
import { SftpWorkspace } from "./SftpWorkspace";

/** Folders, and files for names with a `.`. */
const folders = (names: string[]): FileEntry[] => names.map((name) => name.includes(".")
  ? { name, kind: "file", size: 4, modified: null, permissions: 0o644, linkTarget: null }
  : { name, kind: "dir", size: 0, modified: null, permissions: null, linkTarget: null });

// Local files are session 1 (home `/Users/me`), the Host's are session 2 (home `/home/me`).
vi.mock("@/lib/ipc/files", () => {
  const trees: Record<number, Record<string, string[]>> = {
    1: { "/Users/me": ["src", "docs", "app.conf"], "/Users/me/src": [], "/Users/me/docs": [] },
    2: { "/home/me": ["src", "app.conf"], "/home/me/src": [] },
  };
  const homes: Record<number, string> = { 1: "/Users/me", 2: "/home/me" };
  return {
    openLocalFiles: vi.fn(() => Promise.resolve(1)),
    connectFiles: vi.fn(() => Promise.resolve(2)),
    listFiles: vi.fn((id: number, path: string) => {
      const resolved = path === "" || path === "~" ? homes[id]! : path;
      const names = trees[id]![resolved];
      return names
        ? Promise.resolve({ path: resolved, entries: folders(names) })
        : Promise.reject({ kind: "notFound", message: resolved, details: { path: resolved } });
    }),
    closeFiles: vi.fn(() => Promise.resolve()),
    readFile: vi.fn((id: number, path: string) => Promise.resolve(new TextEncoder().encode(`${id}:${path}`))),
    openLocalPath: vi.fn(() => Promise.resolve()),
    deleteLocalFiles: vi.fn(),
    deleteFiles: vi.fn(),
    compareFolders: vi.fn(() => Promise.resolve({
      entries: [{ path: "docs", difference: "localOnly", local: { kind: "dir", size: 0, modified: null, permissions: null }, remote: null }],
      excluded: 0,
    })),
  };
});
vi.mock("@/lib/ipc/transfers", async (original) => ({
  ...(await original<typeof import("@/lib/ipc/transfers")>()),
  onOsFileDrag: vi.fn(() => Promise.resolve(() => {})),
  watchTransfers: vi.fn(() => Promise.resolve(() => {})),
}));
vi.mock("@/lib/ipc/edit", () => ({ maxEditSize: 10 * 1024 * 1024 }));

const host: Host = {
  id: "web",
  name: "web",
  address: "10.0.0.5",
  port: 22,
  user: "deploy",
  auth: { type: "password" },
  jumpHost: null,
  groupId: null,
  forwards: [],
};

let root: Root | null = null;
let container: HTMLElement;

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
  act(() => root?.unmount());
  root = null;
  container.remove();
});

async function render(linked: boolean, onLinkedChange: (linked: boolean) => void) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <TooltipProvider>
        <SftpWorkspace id="sftp-1" host={host} active={false} linked={linked} onStatusChange={() => {}} onLinkedChange={onLinkedChange} />
      </TooltipProvider>,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const linkToggle = () => container.querySelector<HTMLButtonElement>("button[aria-label^='Link folders'], button[aria-label$='linking folders']")!;
const local = () => container.querySelector<HTMLElement>("section[aria-label='Local files']")!;
const remote = () => container.querySelector<HTMLElement>("section[aria-label='web']")!;
const columns = () => [local(), remote()];

async function openRow(section: HTMLElement, name: string) {
  const row = [...section.querySelectorAll<HTMLElement>("[role='row']")].find((r) => r.textContent?.includes(name));
  await act(async () => {
    row!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("the SFTP tab's linked browsing", () => {
  it("has its switch between the two columns, and reports each change to be saved with the tab", async () => {
    const changes: boolean[] = [];
    await render(false, (linked) => changes.push(linked));

    const toggle = linkToggle();
    // One switch for both columns, laid over the divider between them (outside either column).
    for (const column of columns()) {
      expect(column.contains(toggle)).toBe(false);
      expect(toggle.parentElement!.contains(column)).toBe(true);
    }
    expect(toggle.getAttribute("aria-pressed")).toBe("false");

    act(() => toggle.click());
    expect(linkToggle().getAttribute("aria-pressed")).toBe("true");
    act(() => linkToggle().click());
    expect(changes).toEqual([true, false]);
  });

  it("starts on when the tab saved it on, and says when the other side cannot follow", async () => {
    await render(true, () => {});
    expect(linkToggle().getAttribute("aria-pressed")).toBe("true");

    await openRow(local(), "docs");

    const notices = [...container.querySelectorAll("[role='status']")].map((status) => status.textContent);
    expect(notices).toContain("No folder “docs” in web. Linked browsing is paused.");
    expect(linkToggle().getAttribute("aria-label")).toBe("Resume linking folders");
  });
});

describe("comparing files in the SFTP tab", () => {
  it("compares a local file with a remote one", async () => {
    await render(false, () => {});
    const row = (section: HTMLElement) => [...section.querySelectorAll<HTMLElement>("[role='row']")]
      .find((r) => r.textContent?.includes("app.conf"))!;
    const choose = async (section: HTMLElement, label: string) => {
      await act(async () => row(section).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 })));
      const item = [...document.querySelectorAll<HTMLElement>("[role='menuitem']")].find((i) => i.textContent?.startsWith(label))!;
      await act(async () => item.click());
    };
    try {
      await choose(local(), "Select for compare");
      await choose(remote(), "Compare with “app.conf”");
      const { left, right } = fileCompare.getState().shown!;
      expect([left.place, left.path]).toEqual([{ kind: "local" }, "/Users/me/app.conf"]);
      expect([right.place, right.path]).toEqual([{ kind: "host", host }, "/home/me/app.conf"]);
      await expect(left.read()).resolves.toEqual(new TextEncoder().encode("1:/Users/me/app.conf"));
      await expect(right.read()).resolves.toEqual(new TextEncoder().encode("2:/home/me/app.conf"));
    } finally {
      fileCompare.setState({ marked: null, shown: null });
    }
  });
});

describe("comparing folders in the SFTP tab", () => {
  it("compares the local folder shown with the remote folder shown", async () => {
    await render(false, () => {});
    const open = container.querySelector<HTMLButtonElement>("button[aria-label='Compare folders']")!;
    expect(remote().contains(open)).toBe(true);
    await act(async () => {
      open.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(compareFolders).toHaveBeenCalledWith(2, "/Users/me", "/home/me", expect.any(AbortSignal), expect.any(Function));
    const dialog = document.querySelector<HTMLElement>("[role='dialog']")!;
    expect(dialog.textContent).toContain("docs");
    expect(dialog.textContent).toContain("Only on this computer");
  });
});
