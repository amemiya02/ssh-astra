import { defineSection } from "@/lib/storage";
import type { FileSort, SortKey } from "./fileList";

/** How File panels display files, interact with Terminals, and open remote edits. */
export interface FilesPrefs {
  /** Show dotfiles. */
  showHidden: boolean;
  sort: FileSort;
  showModified: boolean;
  showPermissions: boolean;
  terminalFollowsFilePanel: boolean;
  /** Absolute application path, or null for the system default: Remote edit's default application. */
  remoteEditApplication: string | null;
  /** Applications chosen for file types, which win over `remoteEditApplication` (`open-with.ts`). */
  typeApplications: TypeApplication[];
}

/** A file type's application: an absolute path, or null for the system default. */
export interface TypeApplication {
  /** Lower-case file name extension without its dot (`fileType`). */
  type: string;
  application: string | null;
}

/** The most rules kept; more are dropped when the section is read. */
export const maxTypeApplications = 200;

export const defaultFilesPrefs: FilesPrefs = {
  showHidden: false,
  sort: { key: "name", direction: "asc" },
  showModified: true,
  showPermissions: false,
  terminalFollowsFilePanel: false,
  remoteEditApplication: null,
  typeApplications: [],
};

const sortKeys: readonly SortKey[] = ["name", "size", "modified", "permissions"];

/** The `files` section of the settings file. */
export const filesSetting = defineSection<FilesPrefs>("files", defaultFilesPrefs, (raw) => {
  const value = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const sort = typeof value.sort === "object" && value.sort !== null ? (value.sort as Record<string, unknown>) : {};
  return {
    showHidden: typeof value.showHidden === "boolean" ? value.showHidden : defaultFilesPrefs.showHidden,
    sort: {
      key: sortKeys.includes(sort.key as SortKey) ? (sort.key as SortKey) : defaultFilesPrefs.sort.key,
      direction: sort.direction === "desc" ? "desc" : "asc",
    },
    showModified: typeof value.showModified === "boolean" ? value.showModified : defaultFilesPrefs.showModified,
    showPermissions: typeof value.showPermissions === "boolean" ? value.showPermissions : defaultFilesPrefs.showPermissions,
    terminalFollowsFilePanel: typeof value.terminalFollowsFilePanel === "boolean"
      ? value.terminalFollowsFilePanel : defaultFilesPrefs.terminalFollowsFilePanel,
    remoteEditApplication: typeof value.remoteEditApplication === "string" && value.remoteEditApplication.trim()
      ? value.remoteEditApplication : null,
    typeApplications: parseTypeApplications(value.typeApplications),
  };
});

/** A rule's type as saved: lower case, leading dots dropped; null when it cannot be a file name extension. */
export function normalizeFileType(text: string): string | null {
  const type = text.trim().replace(/^\.+/, "").toLowerCase();
  return type.length > 0 && type.length <= 32 && /^[^\s./\\\p{Cc}]+$/u.test(type) ? type : null;
}

function parseTypeApplications(raw: unknown): TypeApplication[] {
  if (!Array.isArray(raw)) return [];
  const rules = new Map<string, string | null>();
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const { type, application } = item as Record<string, unknown>;
    const normalized = typeof type === "string" ? normalizeFileType(type) : null;
    const valid = application === null || (typeof application === "string" && application.trim() !== "");
    if (normalized === null || !valid) continue;
    rules.delete(normalized);
    rules.set(normalized, application);
  }
  return [...rules].slice(-maxTypeApplications).map(([type, application]) => ({ type, application }));
}
