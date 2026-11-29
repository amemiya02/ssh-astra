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

function pair(compare: FolderPair["compare"]): FolderPair {
  return { localPath: "/Users/me/site", remotePath: "/srv/10.0.0.5/site", hostName: "web-1", compare };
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
});
