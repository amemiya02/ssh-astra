import { invoke } from "@tauri-apps/api/core";

/** The kinds of record a Backup holds (`ItemKind` in the core's sync document). */
export type BackupItemKind = "group" | "host" | "snippet" | "trigger" | "order" | "setting";

export interface BackupItemKey {
  kind: BackupItemKind;
  id: string;
}

export interface RestoreEntry extends BackupItemKey {
  name: string;
}

export interface RestoreConflict extends RestoreEntry {
  reason: "bothChanged" | "deletedHere" | "deletedThere";
}

/** A repair that makes the restored data loadable. */
export interface RestoreNotice {
  key: BackupItemKey;
  name: string;
  problem: "movedToTop" | "jumpHostCleared" | "snippetHostRemoved" | "loopBroken";
}

/** What one restore mode would do (`RestorePreview` in the core). */
export interface RestorePreview {
  added: RestoreEntry[];
  /** Replace: records here that take the Backup's version. */
  changed: RestoreEntry[];
  /** Replace: records here the Backup does not have. */
  removed: RestoreEntry[];
  /** Merge: records that differ, to choose for. */
  conflicts: RestoreConflict[];
  /** Merge: names of new Backup Hosts that a Host here already has. */
  clashes: string[];
  /** Portable settings that change, by id (`terminal.fontSize`). */
  settings: string[];
  notices: RestoreNotice[];
}

export interface OpenedBackup {
  token: string;
  writtenAt: number;
  writtenBy: string;
  merge: RestorePreview;
  replace: RestorePreview;
}

export type RestoreMode = "merge" | "replace";
export type { NameClash } from "./hosts";
import type { NameClash } from "./hosts";

export interface RestoreChoices {
  clash: NameClash;
  /** Conflicts that take the Backup's version; the others keep this computer's. */
  takeBackup: BackupItemKey[];
}

/** A Backup file's extension, without the dot. */
export const backupExtension = "sshastra-backup";

/** Writes every Host, Group, Snippet, Trigger and portable setting to `path`, encrypted under `passphrase`. */
export function exportBackup(path: string, passphrase: string): Promise<void> {
  return invoke("backup_export", { path, passphrase });
}

/** Decrypts a Backup and previews both restore modes; nothing changes yet. */
export function openBackup(path: string, passphrase: string): Promise<OpenedBackup> {
  return invoke("backup_open", { path, passphrase });
}

export function restoreBackup(token: string, mode: RestoreMode, choices: RestoreChoices): Promise<void> {
  return invoke("backup_restore", { token, mode, choices });
}

/** Forgets an opened Backup that is not restored. */
export function discardBackup(token: string): Promise<void> {
  return invoke("backup_discard", { token });
}
