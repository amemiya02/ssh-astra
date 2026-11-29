import { conflictActions, type ConflictAction } from "@/lib/ipc/transfers";
import { defineSection } from "@/lib/storage";

/** `transfers.conflictAnswer`: ask, or settle every conflict with one action. Mirrors `ConflictDefault`. */
export type ConflictDefault = "ask" | ConflictAction;

export const conflictDefaults: readonly ConflictDefault[] = ["ask", ...conflictActions];

/**
 * The `transfers` section of the settings file. The backend applies `concurrency`,
 * `speedLimit`, `preventSleep`, `packFolders`, `keepMetadata`, `skipIdentical`, `conflictAnswer` and `uploadExclude` as soon as they are saved (a
 * new speed limit reaches running transfers at once), and
 * reads `inTerminalDownloadDirectory` when an In-terminal transfer starts.
 * `panelCollapsed` is the transfer panel's UI state.
 */
export interface TransferSettings {
  /** How many transfers run at once; the rest wait in order. */
  concurrency: number;
  preventSleep: boolean;
  /** A folder with many files moves as one archive stream where the server allows it. */
  packFolders: boolean;
  /** Copied files get their source's modification time and permissions. */
  keepMetadata: boolean;
  /** A destination file with the source's size and modification time is skipped without asking. */
  skipIdentical: boolean;
  /** What to do with a file already at the destination without asking; `ask` asks each time. */
  conflictAnswer: ConflictDefault;
  /** The most bytes per second all running transfers move together; 0 is no limit. Kept per computer. */
  speedLimit: number;
  /**
   * Patterns of entries a folder upload neither walks nor copies (core `ExcludeRules`: case-sensitive,
   * `*` / `?` within a name, `**` any folders, a `/` inside anchors to the folder, a trailing `/` folders only).
   */
  uploadExclude: string[];
  /** Where In-terminal downloads (`tsz`) are saved; `null` asks for a folder each time. */
  inTerminalDownloadDirectory: string | null;
  panelCollapsed: boolean;
}

export const maxConcurrency = 10;

/** Mirrors core `DEFAULT_UPLOAD_EXCLUDE`: version control and dependency folders. */
export const defaultUploadExclude: readonly string[] = [".git", ".hg", ".svn", "node_modules", "__pycache__", ".venv"];

/** The patterns in a typed list, separated by commas or line breaks. */
export function parseExcludePatterns(text: string): string[] {
  return text.split(/[,\n]/).map((pattern) => pattern.trim()).filter((pattern) => pattern !== "");
}

export const defaultTransferSettings: TransferSettings = {
  concurrency: 3,
  preventSleep: true,
  packFolders: true,
  keepMetadata: true,
  skipIdentical: true,
  conflictAnswer: "ask",
  speedLimit: 0,
  uploadExclude: [...defaultUploadExclude],
  inTerminalDownloadDirectory: null,
  panelCollapsed: false,
};

/** The choices on the Settings tab. */
export const concurrencyChoices = [1, 2, 3, 5, 8] as const;

const kib = 1024;
const mib = 1024 * kib;

/** The speed limits on the Settings tab, in bytes per second; 0 is no limit. */
export const speedLimitChoices = [0, 256 * kib, 512 * kib, mib, 2 * mib, 5 * mib, 10 * mib, 20 * mib, 50 * mib] as const;

export const transferSetting = defineSection<TransferSettings>("transfers", defaultTransferSettings, (raw) => {
  const value = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const concurrency =
    typeof value.concurrency === "number" && Number.isFinite(value.concurrency)
      ? Math.min(maxConcurrency, Math.max(1, Math.round(value.concurrency)))
      : defaultTransferSettings.concurrency;
  return {
    concurrency,
    preventSleep: value.preventSleep !== false,
    packFolders: value.packFolders !== false,
    keepMetadata: value.keepMetadata !== false,
    skipIdentical: value.skipIdentical !== false,
    conflictAnswer: conflictDefaults.find((answer) => answer === value.conflictAnswer) ?? "ask",
    speedLimit:
      typeof value.speedLimit === "number" && Number.isFinite(value.speedLimit) && value.speedLimit > 0
        ? Math.round(value.speedLimit)
        : 0,
    uploadExclude: Array.isArray(value.uploadExclude)
      ? value.uploadExclude
          .filter((pattern): pattern is string => typeof pattern === "string")
          .map((pattern) => pattern.trim())
          .filter((pattern) => pattern !== "")
      : [...defaultUploadExclude],
    inTerminalDownloadDirectory:
      typeof value.inTerminalDownloadDirectory === "string" && value.inTerminalDownloadDirectory !== ""
        ? value.inTerminalDownloadDirectory
        : null,
    panelCollapsed: value.panelCollapsed === true,
  };
});
