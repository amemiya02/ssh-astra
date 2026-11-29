import { Channel, invoke } from "@tauri-apps/api/core";
import { connectPromptChannel, type ConnectPrompt, type PromptAnswer } from "./connect";
import type { HostId } from "./hosts";
import type { TransferHost, TransferId } from "./transfers";

/** Mirrors `sshastra_core::files::FsId`: one open remote file system (a File panel's SFTP session). */
export type FsId = number;

/** Listing metadata for one ordinary remote file. The OS asks for its bytes after a drop. */
export interface FilePromise {
  id: FsId;
  directory: string;
  name: string;
  size: number | null;
  modified: number | null;
}

export function dragFileOut(file: FilePromise, gesture: number, onStart: () => void): Promise<boolean> {
  return invoke("files_drag_out", { file, gesture, onStart: new Channel<null>(onStart) });
}

export function cancelFileDragExit(gesture: number): Promise<void> {
  return invoke("files_cancel_drag_exit", { gesture });
}

/** Mirrors `sshastra_core::files::DragStageId`: one staged drag out (ADR 0008). */
export type DragStageId = number;

/** A staged drag out: its folder in this run's temp folder and the downloads filling it. */
export interface StagedDragOut {
  id: DragStageId;
  transfers: TransferId[];
}

/** Downloads remote `paths` (absolute) on `host` into a new staging folder for a later system drag. */
export function stageDragOut(host: TransferHost, paths: string[]): Promise<StagedDragOut> {
  return invoke("files_drag_out_stage", { host, paths });
}

/** Drags the staged files out while the pointer press is held; `true` once a target took a copy. */
export function dragStagedOut(id: DragStageId): Promise<boolean> {
  return invoke("files_drag_out_staged", { id });
}

/** Deletes a staged drag's files. */
export function discardDragOut(id: DragStageId): Promise<void> {
  return invoke("files_drag_out_discard", { id });
}

/** Mirrors `sshastra_core::files::FileKind`. */
export type FileKind = "file" | "dir" | "symlink" | "other";

/** Mirrors `sshastra_core::files::FileEntry`. */
export interface FileEntry {
  name: string;
  kind: FileKind;
  /** Bytes. */
  size: number;
  /** SFTP omitted the size, leaving the display value at zero. */
  sizeUnknown?: boolean;
  /** Seconds since the Unix epoch. */
  modified: number | null;
  /** Permission bits only, e.g. `0o755`. */
  permissions: number | null;
  /** Numeric ownership when reported by SFTP. */
  uid?: number | null;
  gid?: number | null;
  /** For a symlink, what it points to (`null` if it dangles). */
  linkTarget: FileKind | null;
}

/** A directory's resolved absolute path and its entries, unordered. */
export interface Listing {
  path: string;
  entries: FileEntry[];
}

export type NameSearchMode = "substring" | "wildcard";

export interface NameMatch {
  parent: string;
  name: string;
}

export interface NameSearchResult {
  matches: NameMatch[];
  visited: number;
  limitReached: boolean;
  skippedDirectories: boolean;
}

/**
 * Mirrors `sshastra_core::files::FsCapabilities`: the optional operations an open file system
 * supports. The File panel hides the entries for the rest and says so.
 */
export interface FsCapabilities {
  /** Renaming, which cut / paste and drag moves also use. */
  rename: boolean;
  /** Mode and ownership edits. */
  permissions: boolean;
  /** Name search. */
  search: boolean;
  /** Compress and extract. */
  archive: boolean;
  /** A folder with many files can move as one archive stream. */
  packed: boolean;
  /** A stopped transfer continues from its staged bytes instead of starting over. */
  resume: boolean;
  /** `$NAME` in the path bar is looked up on the Host (`environmentVariable`). */
  environment: boolean;
  /** Creating symlinks (`createSymlink`). */
  symlink?: boolean;
  /**
   * Limited file access: the server has no SFTP, so files are browsed with `ls` and moved with
   * `scp`. Not an operation; the File panel says so.
   */
  limited?: boolean;
}

/** Mirrors `sshastra_core::files::PermissionChange`. */
export interface PermissionChange {
  mode?: number;
  uid?: number;
  gid?: number;
  scope: "entry" | "recursive" | "directoriesOnly";
}

/**
 * Opens an SFTP session over the Host's live Connection (the one its Terminal uses); never
 * connects. Rejects with `kind: "notConnected"` if the Host has no Connection.
 */
export function openFiles(hostId: HostId): Promise<FsId> {
  return invoke<FsId>("files_open", { hostId });
}

/**
 * Opens an Elevated file access session (ADR 0005) over the Host's live Connection: its
 * sftp-server under `sudo`. `ask` answers sudo's password question (`sudoPassword`). Rejects with
 * `notConnected`, `sudoUnavailable`, `sftpServerNotFound`, `sudoPasswordIncorrect`,
 * `sudoRefused` / `sudoTimedOut` (`details.output`: what sudo said) or `cancelled`.
 */
export function openElevatedFiles(hostId: HostId, ask: (prompt: ConnectPrompt) => Promise<PromptAnswer>): Promise<FsId> {
  return invoke<FsId>("files_open_elevated", { hostId, onPrompt: connectPromptChannel(ask) });
}

/** The optional operations the open file system `id` supports. */
export function fileCapabilities(id: FsId): Promise<FsCapabilities> {
  return invoke<FsCapabilities>("files_capabilities", { id });
}

/**
 * The value of the environment variable `name` (letters, digits and `_`, not starting with a
 * digit) where the file system `id` lives; `null` when it is not set. The value is plain text.
 */
export function environmentVariable(id: FsId, name: string): Promise<string | null> {
  return invoke<string | null>("files_environment_variable", { id, name });
}

/** Resolves the remote Home folder over the Host's live Connection. */
export function remoteHomeDirectory(hostId: HostId): Promise<string> {
  return invoke("files_remote_home", { hostId });
}

/** Connects for a standalone SFTP tab, without opening a Terminal. */
export function connectFiles(hostId: HostId, ask: (prompt: ConnectPrompt) => Promise<PromptAnswer>): Promise<FsId> {
  return invoke("files_connect", { hostId, onPrompt: connectPromptChannel(ask) });
}

export function openLocalFiles(): Promise<FsId> {
  return invoke("files_local_open");
}

export function deleteLocalFiles(_id: FsId, paths: string[]): Promise<void> {
  return invoke("files_local_delete", { paths });
}

export function openLocalPath(path: string): Promise<void> {
  return invoke("files_local_open_path", { path });
}

/** Mirrors `sshastra_core::files::ProbedPath`: a path named in Terminal output that exists. */
export interface ProbedPath {
  /** As looked up, `~` expanded. */
  path: string;
  kind: "file" | "dir";
  /** Bytes; 0 for a folder. */
  size: number;
}

/** Which of `paths` (absolute, `~/x`) exist on the Host, over its shared SFTP session; at most 10 are checked. */
export function probeRemotePaths(hostId: HostId, paths: string[]): Promise<(ProbedPath | null)[]> {
  return invoke("files_probe_paths", { hostId, paths });
}

/** Which local `paths` exist; at most 10 are checked. */
export function probeLocalPaths(paths: string[]): Promise<(ProbedPath | null)[]> {
  return invoke("files_local_probe_paths", { paths });
}

/** Shows a local file or folder in the system file manager. */
export function revealLocalPath(path: string): Promise<void> {
  return invoke("files_local_reveal", { path });
}

/**
 * Lists a directory. `""` and `~` are the home directory, `~/x` is under it; the server
 * resolves the rest (`..`, symlinks). Rejects with `notFound`, `permissionDenied`,
 * `notADirectory`, `timedOut`, `protocol` or `notOpen` (the file operations below too, plus
 * `alreadyExists`).
 */
export function listFiles(id: FsId, path: string): Promise<Listing> {
  return invoke<Listing>("files_list", { id, path });
}

/**
 * The whole contents of the file `path`, for the File panel's preview. Rejects with `tooLarge`
 * past the Remote edit limit (`maxEditSize`).
 */
export async function readFile(id: FsId, path: string): Promise<Uint8Array> {
  return new Uint8Array(await invoke<ArrayBuffer>("files_read", { id, path }));
}

/** Creates the directory `path`. Rejects with `alreadyExists` when the name is taken. */
export function createDir(id: FsId, path: string): Promise<void> {
  return invoke("files_create_dir", { id, path });
}

/** Creates an empty file at `path`. Rejects with `alreadyExists` when the name is taken. */
export function createEmptyFile(id: FsId, path: string): Promise<void> {
  return invoke("files_create_empty", { id, path });
}

/** Renames (moves) `from` to `to`; rejects with `alreadyExists` rather than replacing `to`. */
export function renameFile(id: FsId, from: string, to: string): Promise<void> {
  return invoke("files_rename", { id, from, to });
}

/** How `copyEntry` copied: by the Host itself, or through this computer where it could not. */
export type CopyRoute = "host" | "throughThisComputer";

/**
 * Copies the file, folder or symlink `from` to `to` on the same Host, keeping modes and times;
 * rejects with `alreadyExists` rather than replacing `to`, `copyIntoItself` for a folder into itself.
 */
export function copyEntry(id: FsId, from: string, to: string): Promise<CopyRoute> {
  return invoke("files_copy", { id, from, to });
}

/** Creates the symlink `link` pointing to `target` (stored as given); rejects with `alreadyExists` when taken. */
export function createSymlink(id: FsId, target: string, link: string): Promise<void> {
  return invoke("files_create_symlink", { id, target, link });
}

/** Mirrors `sshastra_core::files::ArchiveTools`: which archive programs the Host has. */
export interface ArchiveTools {
  tar: boolean;
  gzip: boolean;
  zip: boolean;
  unzip: boolean;
  bzip2: boolean;
  xz: boolean;
  zstd: boolean;
  mktemp: boolean;
  link: boolean;
}

/** Which archive programs the Host behind `id` has (probed once per Connection). */
export function archiveTools(id: FsId): Promise<ArchiveTools> {
  return invoke<ArchiveTools>("files_archive_tools", { id });
}

/** Creates a new tar.gz or zip (by `archive`'s extension) on the Host from entries in one directory. */
export function compressFiles(id: FsId, directory: string, names: readonly string[], archive: string): Promise<void> {
  return invoke("files_compress", { id, directory, names, archive });
}

/** Expands one archive on the Host into a new sibling folder (a single compressed file: a new sibling file). */
export function extractArchive(id: FsId, directory: string, archive: string): Promise<void> {
  return invoke("files_extract_archive", { id, directory, archive });
}

/**
 * How many entries deleting `paths` removes: each path itself plus, for a directory, everything
 * under it (symlinks are not followed). For the delete confirmation.
 */
export function countFiles(id: FsId, paths: string[]): Promise<number> {
  return invoke<number>("files_count", { id, paths });
}

/** Totals the bytes in a real folder. An aborted scan returns `null`. */
export function folderSize(id: FsId, path: string, signal: AbortSignal): Promise<number | null> {
  return scanFiles("files_folder_size", id, { path }, signal);
}

/** Mirrors `sshastra_core::files::FileChecksum`: `computedBy` says whether the Host worked it out or the file was read here. */
export interface FileChecksum {
  sha256: string;
  computedBy: "host" | "thisComputer";
}

/** A file's SHA-256, by the Host where it can, else read through this computer. An aborted scan returns `null`. */
export function fileChecksum(id: FsId, path: string, signal: AbortSignal): Promise<FileChecksum | null> {
  return scanFiles("files_checksum", id, { path }, signal);
}

/** Mirrors `sshastra_core::files::DiskSpace`, in bytes. */
export interface DiskSpace {
  total: number;
  /** Free for the login user. */
  available: number;
}

/** Mirrors the app's `FileProperties`: each `null` when the server cannot say. */
export interface FileProperties {
  owner: string | null;
  group: string | null;
  disk: DiskSpace | null;
}

/** The names of `uid` / `gid` on the Host and the free space of the file system holding `path`. */
export function fileProperties(id: FsId, path: string, uid: number | null, gid: number | null): Promise<FileProperties> {
  return invoke<FileProperties>("files_properties", { id, path, uid, gid });
}

/** Searches descendant names on SFTP. An aborted scan returns `null`. */
export function searchNames(
  id: FsId, path: string, query: string, mode: NameSearchMode, signal: AbortSignal,
): Promise<NameSearchResult | null> {
  return scanFiles("files_search_names", id, { path, query, mode }, signal);
}

/** Mirrors `sshastra_core::files::FileStat`. */
export interface FileStat {
  kind: FileKind;
  size: number;
  /** Seconds since the Unix epoch. */
  modified: number | null;
  permissions: number | null;
}

/** Mirrors `sshastra_core::files::Difference`. */
export type FolderDifference = "localOnly" | "remoteOnly" | "size" | "modified" | "kind" | "same";

/** Mirrors `sshastra_core::files::FolderEntry`: `path` is relative to both compared folders, `/`-separated. */
export interface FolderEntry {
  path: string;
  difference: FolderDifference;
  local: FileStat | null;
  remote: FileStat | null;
}

/** Mirrors `sshastra_core::files::FolderComparison`; entries sorted by path. */
export interface FolderComparison {
  entries: FolderEntry[];
  /** Entries the upload exclude patterns left out. */
  excluded: number;
}

/**
 * Compares the local folder `localPath` with the remote folder `remotePath` of File panel `id`.
 * `onProgress` hears how many entries are compared so far. An aborted comparison returns `null`.
 */
export function compareFolders(
  id: FsId, localPath: string, remotePath: string, signal: AbortSignal, onProgress: (compared: number) => void,
): Promise<FolderComparison | null> {
  const progress = new Channel<number>();
  progress.onmessage = onProgress;
  return scanFiles("files_compare_folders", id, { localPath, remotePath, onProgress: progress }, signal);
}

async function scanFiles<T>(
  command: string, id: FsId, args: Record<string, unknown>, signal: AbortSignal,
): Promise<T | null> {
  if (signal.aborted) return null;
  const finished = new AbortController();
  const onStart = new Channel<number>();
  onStart.onmessage = (requestId) => {
    if (finished.signal.aborted) return;
    const cancel = () => { void invoke("files_cancel_scan", { id, requestId }).catch(() => {}); };
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true, signal: finished.signal });
  };
  try {
    return await invoke<T | null>(command, { ...args, id, onStart });
  } finally {
    finished.abort();
  }
}

/** Deletes `paths`, directories recursively; symlinks are deleted, not followed. Stops at the first failure. */
export function deleteFiles(id: FsId, paths: string[]): Promise<void> {
  return invoke("files_delete", { id, paths });
}

/** Edits ownership of `path` and applies the mode to the requested scope. */
export function chmodFile(id: FsId, path: string, change: PermissionChange): Promise<void> {
  return invoke("files_chmod", { id, path, change });
}

export function closeFiles(id: FsId): Promise<void> {
  return invoke("files_close", { id });
}

/** Mirrors `sshastra_core::files::AutoUploadStop`: why an auto-upload stopped by itself. */
export type AutoUploadStop = "connectionLost" | "folderGone" | "watchFailed";

/** Mirrors `sshastra_core::files::AutoUploadReport`: an auto-upload's counts so far. */
export interface AutoUploadReport {
  uploaded: number;
  renamed: number;
  skippedDeletes: number;
  /** Why the last batch did not go through, if it did not. */
  failure?: string;
  stopped?: AutoUploadStop;
}

/** An auto-upload's id, for `stopAutoUpload`. */
export type AutoUploadId = number;

/**
 * Uploads the changes made in the local folder `localPath` into `remotePath` on `host` until
 * stopped: changed and new entries are uploaded, renames renamed, deletes left alone. `onReport`
 * hears the counts after each batch, and why it stopped by itself. Refused (`autoUploadElevated`)
 * for an elevated session.
 */
export function startAutoUpload(
  host: TransferHost, localPath: string, remotePath: string, onReport: (report: AutoUploadReport) => void,
): Promise<AutoUploadId> {
  const onEvent = new Channel<AutoUploadReport>();
  onEvent.onmessage = onReport;
  return invoke<AutoUploadId>("auto_upload_start", { host, localPath, remotePath, onEvent });
}

export function stopAutoUpload(id: AutoUploadId): Promise<void> {
  return invoke("auto_upload_stop", { id });
}
