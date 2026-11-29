import { Channel, invoke } from "@tauri-apps/api/core";
import type { BackupItemKind, RestorePreview } from "./backup";

/** Where the sync file lives (`TargetConfig` in `commands/sync.rs`). */
export type SyncTargetConfig = { kind: "folder"; path: string };

/** Why a round failed (`SyncError::kind` in the core). */
export type SyncFailure =
  | "conflict" | "unauthorized" | "certificate" | "notFound" | "unavailable" | "unreachable" | "io"
  | "wrongPassphrase" | "damaged" | "passphraseTooShort" | "local" | "busy";

export type SyncPhase =
  | { type: "off" }
  | { type: "idle" }
  | { type: "syncing" }
  | { type: "conflicts"; count: number }
  | { type: "locked" }
  | { type: "needsUpdate" }
  | { type: "failed"; kind: SyncFailure | string };

/** An item changed on both sides (or changed on one, deleted on the other), waiting for the user. */
export interface SyncConflict {
  kind: BackupItemKind;
  id: string;
  name: string;
  reason: "bothChanged" | "deletedHere" | "deletedThere";
  localAt: number | null;
  remoteAt: number | null;
  remoteBy: string | null;
}

export interface SyncStatus {
  phase: SyncPhase;
  target: SyncTargetConfig | null;
  lastSync: number | null;
  conflicts: SyncConflict[];
  /** Whether the passphrase can be kept in the system keychain. */
  keychain: boolean;
}

export interface TargetPreview {
  /** Whether the target already holds a sync file. */
  existing: boolean;
  /** With a passphrase: what joining would add and which items differ. */
  preview: RestorePreview | null;
}

/** Which side a conflict keeps. */
export type SyncChoice = "local" | "remote";

/** The current status, then every change. */
export function watchSync(onChange: (status: SyncStatus) => void): Promise<SyncStatus> {
  const channel = new Channel<SyncStatus>();
  channel.onmessage = onChange;
  return invoke("sync_watch", { onChange: channel });
}

export function syncNow(): Promise<void> {
  return invoke("sync_now");
}

/** Whether `target` holds a sync file and, with its passphrase, what joining it would do. */
export function previewSyncTarget(target: SyncTargetConfig, passphrase: string | null): Promise<TargetPreview> {
  return invoke("sync_preview", { target, passphrase });
}

export function enableSync(target: SyncTargetConfig, passphrase: string): Promise<void> {
  return invoke("sync_enable", { target, passphrase });
}

export function disableSync(): Promise<void> {
  return invoke("sync_disable");
}

export function unlockSync(passphrase: string): Promise<void> {
  return invoke("sync_unlock", { passphrase });
}

export function resolveSyncConflict(kind: BackupItemKind, id: string, keep: SyncChoice): Promise<void> {
  return invoke("sync_resolve", { kind, id, keep });
}
