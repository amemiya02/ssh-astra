import { describe, expect, it } from "vitest";
import type { FolderEntry } from "@/lib/ipc/files";
import { categoryCounts, defaultCategories, shownFolderEntries, syncable, syncCounts } from "./folder-compare";

const entry = (path: string, difference: FolderEntry["difference"]): FolderEntry => ({ path, difference, local: null, remote: null });

const entries = [
  entry("a", "localOnly"),
  entry("b", "remoteOnly"),
  entry("c", "size"),
  entry("d", "modified"),
  entry("e", "kind"),
  entry("f", "same"),
  entry("g", "same"),
];

describe("folder comparison categories", () => {
  it("counts size, time and kind differences as one category", () => {
    expect(categoryCounts(entries)).toEqual({ localOnly: 1, remoteOnly: 1, different: 3, same: 2 });
  });

  it("shows every difference but hides the same entries at first", () => {
    expect(shownFolderEntries(entries, defaultCategories).map((e) => e.path)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("keeps only the chosen categories, in path order", () => {
    expect(shownFolderEntries(entries, new Set(["same", "localOnly"] as const)).map((e) => e.path)).toEqual(["a", "f", "g"]);
  });
});

describe("folder sync counts", () => {
  const timed = (path: string, difference: FolderEntry["difference"], local: number | null, remote: number | null): FolderEntry => ({
    path, difference,
    local: { kind: "file", size: 1, modified: local, permissions: null },
    remote: { kind: "file", size: 2, modified: remote, permissions: null },
  });

  it("never syncs the same entries or a file against a folder", () => {
    expect(entries.filter(syncable).map((e) => e.path)).toEqual(["a", "b", "c", "d"]);
  });

  it("one way copies the differences and deletes the destination's own entries only when asked", () => {
    const checked = entries.slice(0, 5);
    expect(syncCounts(checked, "upload", false)).toEqual({ copies: 3, deletes: 0, left: 2 });
    expect(syncCounts(checked, "upload", true)).toEqual({ copies: 3, deletes: 1, left: 1 });
    expect(syncCounts(checked, "download", true)).toEqual({ copies: 3, deletes: 1, left: 1 });
  });

  it("both ways copies the newer side, deletes nothing and leaves what it cannot tell", () => {
    const checked = [entry("a", "localOnly"), entry("b", "remoteOnly"),
      timed("c", "size", 5, 4), timed("d", "modified", null, 4), timed("e", "size", 4, 4)];
    expect(syncCounts(checked, "newer", true)).toEqual({ copies: 3, deletes: 0, left: 2 });
  });
});
