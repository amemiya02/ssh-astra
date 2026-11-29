import { describe, expect, it } from "vitest";
import type { FolderEntry } from "@/lib/ipc/files";
import { categoryCounts, defaultCategories, shownFolderEntries } from "./folder-compare";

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
