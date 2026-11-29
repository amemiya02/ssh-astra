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

/** Mirrors `sshastra_core::files::SyncDirection`. */
export type SyncDirection = "upload" | "download" | "newer";

/** In the order the dialog offers them. */
export const syncDirections: readonly SyncDirection[] = ["upload", "download", "newer"];

/** Whether a sync can act on the entry: never on the same entries, nor on a file against a folder. */
export function syncable(entry: FolderEntry): boolean {
  return entry.difference !== "same" && entry.difference !== "kind";
}

/** Whether deleting applies: one way only, to the entries only on the destination. */
export function syncDeletes(direction: SyncDirection): boolean {
  return direction !== "newer";
}

/**
 * What a sync of the checked `entries` does, counted: the mirror of the core's `plan_sync`, for
 * the Sync button and the delete confirmation. Both ways, a file goes from the side with the later
 * time; one with an unknown or equal time is left alone.
 */
export function syncCounts(entries: readonly FolderEntry[], direction: SyncDirection, deletes: boolean): { copies: number; deletes: number; left: number } {
  const counts = { copies: 0, deletes: 0, left: 0 };
  const destinationOnly = direction === "upload" ? "remoteOnly" : direction === "download" ? "localOnly" : null;
  for (const entry of entries) {
    if (!syncable(entry)) counts.left++;
    else if (entry.difference === destinationOnly) counts[deletes ? "deletes" : "left"]++;
    else if (direction !== "newer" || entry.difference === "localOnly" || entry.difference === "remoteOnly") counts.copies++;
    else {
      const local = entry.local?.modified ?? null;
      const remote = entry.remote?.modified ?? null;
      counts[local !== null && remote !== null && local !== remote ? "copies" : "left"]++;
    }
  }
  return counts;
}
