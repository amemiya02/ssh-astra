import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { open } from "@tauri-apps/plugin-dialog";
import { e2eHooks } from "@/lib/e2e";
import { resolveLanguage } from "@/i18n/language";
import type { FolderEntry, FsId } from "./files";
import { isTemporaryHost, type Host, type HostId } from "./hosts";

/** Mirrors `sshastra_core::files::TransferId`. */
export type TransferId = number;

/** Mirrors `sshastra_core::files::TransferState`. */
export type TransferState =
  | { type: "queued" }
  /** Walking a folder before its sizes are known; `files` found so far. */
  | { type: "calculating"; files: number }
  | { type: "running" }
  /** Running, but nothing has moved for a while (`STALL_AFTER`); `retryTransfer` starts it over. */
  | { type: "stalled" }
  | { type: "paused" }
  /** Waiting until `answerConflict`: `path` already exists at the destination (`destination`); `source` would replace it. */
  | { type: "conflict"; path: string; source: ConflictSide; destination: ConflictSide }
  | { type: "done" }
  | { type: "failed"; message: string }
  | { type: "cancelled" };

/** A transfer endpoint's saved Host identity and label. */
export interface TransferHost {
  id: HostId;
  name: string;
  temporary?: boolean;
  /** The elevated File panel session (ADR 0005) it runs on; its row shows the sudo mark. */
  elevatedFs?: FsId;
}

export function transferHost(host: Host): TransferHost {
  return { id: host.id, name: host.name, ...(isTemporaryHost(host) && { temporary: true }) };
}

/** Mirrors `sshastra_core::files::Transfer`: one dropped or picked file or folder. */
export interface Transfer {
  id: TransferId;
  direction: "upload" | "download" | "copy";
  name: string;
  /** Full paths of the copy's source and target. */
  source: string;
  target: string;
  sourceHost?: TransferHost;
  targetHost?: TransferHost;
  state: TransferState;
  /** Where a queued transfer stands in line: a lower one starts first. Only while queued. */
  queueOrder?: number;
  /** A temporary source that requires a fresh paste after cancellation or failure. */
  privateSource?: boolean;
  unprotected: boolean;
  /** Totals are 0 until a folder has been walked (while `calculating`). */
  bytesDone: number;
  bytesTotal: number;
  filesDone: number;
  filesTotal: number;
  /** Entries of an uploaded folder its exclude patterns skipped (an excluded folder counts once); absent when none. */
  excluded?: number;
}

/** Mirrors `sshastra_core::files::ConflictSide`: one file of a conflict. */
export interface ConflictSide {
  size: number;
  /** Seconds since the Unix epoch; `null` when unknown. */
  modified: number | null;
}

/** Mirrors `sshastra_core::files::ConflictAction`: what to do with a file already at the destination. */
export type ConflictAction = "overwrite" | "skip" | "keepBoth" | "overwriteIfNewer";

export const conflictActions: readonly ConflictAction[] = ["overwrite", "skip", "keepBoth", "overwriteIfNewer"];

/**
 * Mirrors `sshastra_core::files::ConflictAnswer`: an action for this file, or with `All` for
 * every later conflict of the same batch (the files of one upload, download or copy request).
 */
export type ConflictAnswer = ConflictAction | `${ConflictAction}All`;

/**
 * Sends every later change to `onEvent` (progress at most every 100 ms per transfer) and
 * resolves with every transfer now. One watcher at a time: a new call replaces the old.
 */
export function watchTransfers(onEvent: (transfer: Transfer) => void): Promise<Transfer[]> {
  let channel: Channel<Transfer>;
  try {
    channel = new Channel<Transfer>(onEvent);
  } catch {
    return Promise.resolve([]);
  }
  const systemLocale = resolveLanguage(navigator.languages ?? [navigator.language]);
  return invoke<Transfer[]>("transfers_watch", { onEvent: channel, systemLocale });
}

/** Queues uploading local files or folders into `remoteDir` over the Host's live Connection. */
export function uploadFiles(host: TransferHost, paths: string[], remoteDir: string): Promise<TransferId[]> {
  return invoke<TransferId[]>("transfers_upload", { host, paths, remoteDir });
}

/** Queues downloading remote files or folders (absolute paths) into the local folder `localDir`. */
export function downloadFiles(host: TransferHost, paths: string[], localDir: string): Promise<TransferId[]> {
  return invoke<TransferId[]>("transfers_download", { host, paths, localDir });
}

/** Mirrors `sshastra_core::files::SyncLeft`: why a checked entry was left alone. */
export type SyncLeft = "same" | "kind" | "undecided" | "notDeleted";

/** Mirrors `sshastra_core::files::SyncReport`. */
export interface SyncReport {
  /** The copies queued, one batch. */
  queued: TransferId[];
  /** Entries deleted (a folder counts once). */
  removed: number;
  failures: { path: string; message: string }[];
  left: { path: string; reason: SyncLeft }[];
}

/**
 * Syncs the checked `entries` of a comparison of the local folder `localPath` with the remote
 * folder `remotePath`: deletes first (only with `deletes`, which the user confirmed), then every
 * copy as one batch whose conflicts `direction` settles.
 */
export function syncFolders(
  host: TransferHost, localPath: string, remotePath: string, entries: FolderEntry[],
  direction: "upload" | "download" | "newer", deletes: boolean,
): Promise<SyncReport> {
  return invoke<SyncReport>("transfers_sync_folders", { host, localPath, remotePath, entries, direction, delete: deletes });
}

/** Queues copying absolute paths from one Host into a directory on another. */
export function copyRemoteFiles(
  source: TransferHost, paths: string[], target: TransferHost, remoteDir: string,
): Promise<TransferId[]> {
  return invoke<TransferId[]>("transfers_copy_remote", { source, paths, target, remoteDir });
}

export function cancelTransfer(id: TransferId): Promise<void> {
  return invoke("transfer_cancel", { id });
}

export function pauseTransfer(id: TransferId): Promise<void> {
  return invoke("transfer_pause", { id });
}

export function resumeTransfer(id: TransferId): Promise<void> {
  return invoke("transfer_resume", { id });
}

/** Queues a failed or cancelled transfer again (files it already copied are kept), or starts a stalled one over. */
export function retryTransfer(id: TransferId): Promise<void> {
  return invoke("transfer_retry", { id });
}

export function answerConflict(id: TransferId, answer: ConflictAnswer): Promise<void> {
  return invoke("transfer_answer", { id, answer });
}

/** Mirrors `sshastra_core::files::QueueMove`: where to move a queued transfer in line. */
export type QueueMove = "first" | "last" | "up" | "down";

/** Moves a queued transfer in line; one not queued stays put. */
export function moveTransfer(id: TransferId, to: QueueMove): Promise<void> {
  return invoke("transfer_move", { id, to });
}

/** Mirrors `sshastra_core::files::AfterQueue`: what to do once every transfer is finished. */
export type AfterQueue = "notify" | "quit";

/** The one-time action set to follow the queue, if any. */
export function afterQueue(): Promise<AfterQueue | null> {
  return invoke<AfterQueue | null>("transfers_after_queue");
}

/**
 * Sets (or with `null` clears) the one-time action to take once every transfer is finished,
 * for every Window. Resolves with the action now set: `null` when nothing is unfinished.
 */
export function setAfterQueue(action: AfterQueue | null): Promise<AfterQueue | null> {
  return invoke<AfterQueue | null>("transfers_after_queue_set", { action });
}

/** Follows the action after the queue: set or cleared in any Window, or `null` once it ran. */
export function onAfterQueueChanged(handler: (action: AfterQueue | null) => void): Promise<() => void> {
  return listen<AfterQueue | null>("transfers-after-queue", ({ payload }) => handler(payload));
}

/** Hears the queue finishing with `quit` set; only the Window the app brought forward hears it. */
export function onQueueQuit(handler: () => void): Promise<() => void> {
  return getCurrentWebviewWindow().listen("transfers-queue-quit", () => handler());
}

/** Forgets finished transfers. */
export function removeTransfers(ids: TransferId[]): Promise<void> {
  return invoke("transfers_remove", { ids });
}

/** Shows the completed download's local target in the system file manager. */
export function revealDownload(id: TransferId): Promise<void> {
  return invoke("transfer_reveal_download", { id });
}

/** The native picker for files to upload; `null` if cancelled. */
export async function pickFilesToUpload(title: string): Promise<string[] | null> {
  const queued = e2eHooks?.pickedFiles.shift();
  if (queued) return queued;
  const picked = await open({ multiple: true, directory: false, title });
  return picked && picked.length > 0 ? picked : null;
}

/** The native picker for the folder a download goes to; `null` if cancelled. */
export function pickDownloadFolder(title: string): Promise<string | null> {
  return open({ multiple: false, directory: true, title });
}

/** Files dragged from the system's file manager over the window (CSS pixels, from the top left). */
export type OsFileDrag =
  | { type: "over"; x: number; y: number }
  | { type: "drop"; x: number; y: number; paths: string[] }
  | { type: "leave" };

/**
 * Follows files dragged in from the system's file manager (Tauri's native drag and drop).
 * Resolves with the function that stops following.
 */
export async function onOsFileDrag(handler: (drag: OsFileDrag) => void): Promise<() => void> {
  let hasFiles = false;
  return getCurrentWebview().onDragDropEvent(({ payload }) => {
    if (payload.type === "leave") {
      hasFiles = false;
      return handler({ type: "leave" });
    }
    // A native file promise can hover back over its own Window without any local paths.
    if (payload.type === "enter") hasFiles = payload.paths.length > 0;
    // Physical pixels; the page lays out in CSS pixels.
    const scale = window.devicePixelRatio || 1;
    const x = payload.position.x / scale;
    const y = payload.position.y / scale;
    if (payload.type === "drop") {
      hasFiles = false;
      handler({ type: "drop", x, y, paths: payload.paths });
    } else if (hasFiles) handler({ type: "over", x, y });
  });
}
