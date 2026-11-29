import type { FolderDifference, FolderEntry } from "@/lib/ipc/files";

/** What the folder comparison filters by: a size, time or kind difference is one category, `different`. */
export type FolderCategory = "localOnly" | "remoteOnly" | "different" | "same";

/** In the order the filter shows them. */
export const folderCategories: readonly FolderCategory[] = ["localOnly", "remoteOnly", "different", "same"];

/** Shown when a comparison opens: every difference, not the same entries. */
export const defaultCategories: ReadonlySet<FolderCategory> = new Set(["localOnly", "remoteOnly", "different"]);

export function categoryOf(difference: FolderDifference): FolderCategory {
  switch (difference) {
    case "localOnly":
    case "remoteOnly":
    case "same":
      return difference;
    case "size":
    case "modified":
    case "kind":
      return "different";
  }
}

export function categoryCounts(entries: readonly FolderEntry[]): Record<FolderCategory, number> {
  const counts: Record<FolderCategory, number> = { localOnly: 0, remoteOnly: 0, different: 0, same: 0 };
  for (const entry of entries) counts[categoryOf(entry.difference)]++;
  return counts;
}

/** The entries of the `shown` categories, in their order (by path). */
export function shownFolderEntries(entries: readonly FolderEntry[], shown: ReadonlySet<FolderCategory>): FolderEntry[] {
  return entries.filter((entry) => shown.has(categoryOf(entry.difference)));
}
