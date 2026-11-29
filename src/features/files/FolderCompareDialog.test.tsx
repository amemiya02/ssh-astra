import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import { startI18n } from "@/i18n";
import type { FolderComparison, FolderEntry } from "@/lib/ipc/files";
import { setSetting } from "@/lib/storage";
import { FolderCompareDialog, type FolderPair } from "./FolderCompareDialog";

let root: Root | null = null;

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
  setSetting(privacyModeSetting, false);
  document.body.innerHTML = "";
});

const file = (size: number) => ({ kind: "file" as const, size, modified: 1_700_000_000, permissions: 0o644 });

function entry(path: string, difference: FolderEntry["difference"]): FolderEntry {
  return {
    path,
    difference,
    local: difference === "remoteOnly" ? null : file(difference === "size" ? 2048 : 10),
    remote: difference === "localOnly" ? null : file(10),
  };
}

function pair(compare: FolderPair["compare"], sync?: FolderPair["sync"]): FolderPair {
  return { localPath: "/Users/me/site", remotePath: "/srv/10.0.0.5/site", hostName: "web-1", compare, sync };
}

async function show(folders: FolderPair) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<TooltipProvider><FolderCompareDialog pair={folders} onClose={() => {}} /></TooltipProvider>));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")]
  .find((candidate) => candidate.textContent?.startsWith(label) || candidate.getAttribute("aria-label") === label);
const checkbox = (label: string) => document.querySelector<HTMLButtonElement>(`[role="checkbox"][aria-label="${label}"]`)!;
const rows = () => [...document.querySelectorAll('[role="rowgroup"] [role="row"]')].map((row) => row.textContent);

describe("FolderCompareDialog", () => {
  const result: FolderComparison = {
    entries: [
      entry("a.txt", "localOnly"),
      entry("b.txt", "remoteOnly"),
      entry("c.txt", "size"),
      entry("d.txt", "same"),
    ],
    excluded: 2,
  };

  it("lists the differences and hides the same entries until asked", async () => {
    await show(pair(() => Promise.resolve(result)));
    expect(rows()).toHaveLength(3);
    expect(rows()[0]).toContain("Only on this computer");
    expect(rows()[1]).toContain("Only on web-1");
    expect(rows()[2]).toContain("Size differs");
    expect(rows()[2]).toContain("2 KiB");
    expect(document.body.textContent).toContain("2 left out by exclude patterns");

    await act(async () => button("Same")!.click());
    expect(rows()).toHaveLength(4);
    await act(async () => button("Only on this computer")!.click());
    expect(rows().map((row) => row?.includes("a.txt"))).toEqual([false, false, false]);
    expect(button("Same")!.getAttribute("aria-pressed")).toBe("true");
  });

  it("draws only the rows in view of a long list", async () => {
    const entries = Array.from({ length: 20_000 }, (_, n) => entry(`file-${String(n).padStart(5, "0")}`, "localOnly"));
    await show(pair(() => Promise.resolve({ entries, excluded: 0 })));
    expect(rows().length).toBeGreaterThan(0);
    expect(rows().length).toBeLessThan(100);
    expect(document.querySelector('[role="table"]')!.getAttribute("aria-rowcount")).toBe("20000");
  });

  it("shows progress and stops the comparison on Cancel", async () => {
    let signal: AbortSignal | null = null;
    let progress: (compared: number) => void = () => {};
    const compare = vi.fn((given: AbortSignal, onProgress: (compared: number) => void) => {
      signal = given;
      progress = onProgress;
      return new Promise<FolderComparison | null>(() => {});
    });
    await show(pair(compare));
    await act(async () => progress(1234));
    expect(document.body.textContent).toContain("1,234");
    await act(async () => button("Cancel")!.click());
    expect(signal!.aborted).toBe(true);
    expect(document.body.textContent).toContain("The comparison was cancelled.");

    await act(async () => button("Compare again")!.click());
    expect(compare).toHaveBeenCalledTimes(2);
  });

  it("explains a failure", async () => {
    await show(pair(() => Promise.reject({ kind: "notFound", message: "gone", details: { path: "/srv/site" } })));
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("could not be compared");
  });

  it("hides addresses in the remote path in privacy mode", async () => {
    setSetting(privacyModeSetting, true);
    await show(pair(() => Promise.resolve(result)));
    expect(document.body.textContent).not.toContain("10.0.0.5");
  });

  describe("sync", () => {
    const synced = { queued: [1, 2], removed: 0, failures: [], left: [] };
    const withKind: FolderComparison = { entries: [...result.entries, entry("e", "kind")], excluded: 0 };

    it("syncs only the checked entries, one way, without deleting", async () => {
      const sync = vi.fn<NonNullable<FolderPair["sync"]>>(() => Promise.resolve(synced));
      await show(pair(() => Promise.resolve(withKind), sync));
      expect(button("Sync 0 entries")!.disabled).toBe(true);
      expect(checkbox("e").disabled).toBe(true);

      await act(async () => checkbox("a.txt").click());
      await act(async () => checkbox("c.txt").click());
      await act(async () => button("Sync 2 entries")!.click());
      expect(sync).toHaveBeenCalledWith([withKind.entries[0], withKind.entries[2]], "upload", false);
      expect(document.body.textContent).toContain("2 transfers queued");
      expect(checkbox("a.txt").getAttribute("aria-checked")).toBe("false");
    });

    it("deletes only after a confirmation that shows the count", async () => {
      const sync = vi.fn<NonNullable<FolderPair["sync"]>>(() => Promise.resolve({ ...synced, removed: 1 }));
      await show(pair(() => Promise.resolve(result), sync));
      await act(async () => checkbox("Check every entry shown").click());
      const deleteRemote = [...document.querySelectorAll("label")].find((label) => label.textContent === "Delete what is only on web-1")!;
      expect(deleteRemote.querySelector('[role="checkbox"]')!.getAttribute("aria-checked")).toBe("false");
      await act(async () => deleteRemote.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click());

      await act(async () => button("Sync 3 entries")!.click());
      expect(sync).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain("Delete 1 entry on web-1?");
      await act(async () => button("Delete 1 and sync")!.click());
      expect(sync).toHaveBeenCalledWith(result.entries.slice(0, 3), "upload", true);
      expect(document.body.textContent).toContain("1 deleted");
    });

    it("never deletes both ways", async () => {
      const sync = vi.fn<NonNullable<FolderPair["sync"]>>(() => Promise.resolve(synced));
      await show(pair(() => Promise.resolve(result), sync));
      await act(async () => checkbox("Check every entry shown").click());
      const deleteRemote = [...document.querySelectorAll("label")].find((label) => label.textContent === "Delete what is only on web-1")!;
      await act(async () => deleteRemote.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click());
      await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((radio) => radio.textContent === "Both ways, newer wins")!.click());
      // c.txt has the same time on both sides: nothing tells which is newer.
      await act(async () => button("Sync 2 entries")!.click());
      expect(sync).toHaveBeenCalledWith(result.entries.slice(0, 3), "newer", false);
    });
  });
});
