import { defineSection } from "@/lib/storage";

/**
 * The `transfers` section of the settings file. The backend applies `concurrency`,
 * `preventSleep`, `packFolders`, `keepMetadata` and `skipIdentical` as soon as they are saved, and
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
  /** Where In-terminal downloads (`tsz`) are saved; `null` asks for a folder each time. */
  inTerminalDownloadDirectory: string | null;
  panelCollapsed: boolean;
}

export const maxConcurrency = 10;

export const defaultTransferSettings: TransferSettings = {
  concurrency: 3,
  preventSleep: true,
  packFolders: true,
  keepMetadata: true,
  skipIdentical: true,
  inTerminalDownloadDirectory: null,
  panelCollapsed: false,
};

/** The choices on the Settings tab. */
export const concurrencyChoices = [1, 2, 3, 5, 8] as const;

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
    inTerminalDownloadDirectory:
      typeof value.inTerminalDownloadDirectory === "string" && value.inTerminalDownloadDirectory !== ""
        ? value.inTerminalDownloadDirectory
        : null,
    panelCollapsed: value.panelCollapsed === true,
  };
});
