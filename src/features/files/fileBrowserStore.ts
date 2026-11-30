import { createStore, type StoreApi } from "zustand/vanilla";
import type { ConnectionStatus } from "@/features/workspace/tabs";
import { readCommandError, refusal, type CommandError, type ConnectPrompt, type PromptAnswer } from "@/lib/ipc/connect";
import { maxEditSize } from "@/lib/ipc/edit";
import * as ipc from "@/lib/ipc/files";
import type { ArchiveTools, AutoUploadId, AutoUploadReport, AutoUploadStop, FileChecksum, FileEntry, FileProperties, FilePromise, FolderComparison, FsCapabilities, FsId, NameMatch, NameSearchMode, NameSearchResult, PermissionChange } from "@/lib/ipc/files";
import type { HostId } from "@/lib/ipc/hosts";
import type { TransferHost } from "@/lib/ipc/transfers";
import {
  createSharedRemoteEdits,
  type EditCommands,
  type EditConflictAction,
  type RemoteEditItem,
  type RemoteEditKey,
} from "./sharedRemoteEdits";
import { extractTarget } from "./archive-formats";
import { failedPreview, maxPreviewSize, previewOf, previewTarget, type FilePreview } from "./filePreview";
import { baseName, childPath, expandPathVariables, freeName, isDirLike, isFileLike, parentPath, pathVariables } from "./fileList";

/** The SFTP, file operation and remote edit commands a File panel uses (`@/lib/ipc/files`, `@/lib/ipc/edit`); a fake in tests. */
export type FilesApi = Pick<
  typeof ipc,
  "openFiles" | "listFiles" | "closeFiles" | "createDir" | "createEmptyFile" | "renameFile" | "countFiles" | "deleteFiles" | "chmodFile"
  | "folderSize" | "searchNames" | "compressFiles" | "extractArchive"
> & Partial<Pick<typeof ipc, "fileCapabilities" | "archiveTools" | "environmentVariable" | "readFile" | "fileProperties" | "fileChecksum" | "copyEntry" | "createSymlink" | "openElevatedFiles" | "compareFolders" | "startAutoUpload" | "stopAutoUpload">> & EditCommands;

/**
 * A file `open` did not open in the editor without asking: over the size limit (offer a download)
 * or binary-looking (offer to open anyway, or download).
 */
export interface EditQuestion {
  path: string;
  name: string;
  reason: "tooLarge" | "binary";
  /** The application chosen with "Open with" (null: the system default), used if the answer opens it. */
  application?: string | null;
}

/**
 * The panel's auto-upload: the local folder whose changes go to `remotePath` (the folder shown
 * when it was turned on). `stopped` is one that ended by itself; it stays off until the user
 * turns it on again.
 */
export type AutoUploadState =
  | { state: "starting"; localPath: string; remotePath: string }
  | { state: "on"; localPath: string; remotePath: string; report: AutoUploadReport }
  | { state: "stopped"; localPath: string; remotePath: string; report: AutoUploadReport; reason: AutoUploadStop };

/** How a click changes the selection: plain, Cmd/Ctrl, Shift. */
export type SelectMode = "only" | "toggle" | "range";

/** Entries captured in one directory for a cut or a drag. */
export interface FileMove {
  directory: string;
  names: readonly string[];
}

export interface MoveFailure {
  name: string;
  error: CommandError;
}

export type FolderSize =
  | { state: "calculating" }
  | { state: "complete"; bytes: number }
  | { state: "failed"; error: CommandError };

export type NameSearch =
  | { state: "running" | "cancelled" }
  | { state: "complete"; result: NameSearchResult }
  | { state: "failed"; error: CommandError };

/**
 * A directory change the user made in a panel: `from` where, `to` where (as listed), and
 * `entered`, the folder's name when it was entered from the list.
 */
export interface Navigation {
  from: string | null;
  to: string;
  entered?: string;
}

export interface FileBrowserState {
  /** `closed` until `connect`, and again after `disconnect` or a failed open. */
  phase: "closed" | "opening" | "open";
  /** The directory shown (absolute, as the server resolved it); `null` before the first listing. */
  path: string | null;
  /** The directory's entries, unordered (the view sorts and filters them). */
  entries: FileEntry[];
  /** A listing is on its way. */
  loading: boolean;
  /** Why the last open or navigation failed; the previous listing stays shown. */
  error: CommandError | null;
  /**
   * The optional operations the open file system supports (all of them when the API has no
   * `fileCapabilities`); the rest are refused here and hidden by the view.
   */
  capabilities: FsCapabilities;
  /**
   * Which archive programs the Host has, once its Connection answered (asked when the panel opens
   * with `capabilities.archive`); `null` while unknown, in which case nothing is disabled for it.
   */
  archiveTools: ArchiveTools | null;
  /** Selected entry names in `path`. File operations and transfers act on these. */
  selection: ReadonlySet<string>;
  filePromise(directory: string, names: readonly string[]): FilePromise | null;

  /**
   * Opens an SFTP session on the Host's live Connection, then lists where it was (first time:
   * home). With Elevated file access on for the Host, the session runs under `sudo`; if that
   * fails the panel stays closed with the `error` (`elevationFailed`), never falling back.
   */
  connect(): Promise<void>;
  /** The open session's id while it is an Elevated file access session (ADR 0005), for its transfers and edits. */
  elevatedFs: FsId | null;
  /** Elevated file access is on for the Host but did not start; `error` says why. */
  elevationFailed: boolean;
  /** Tries Elevated file access again after it failed. */
  retryElevation(): Promise<void>;
  /** Opens an ordinary session as the login user instead, until the panel closes. */
  openAsUser(): Promise<void>;
  /** The password `sudo` asks for while elevation starts, until answered. */
  sudoPrompt: ConnectPrompt | null;
  answerSudoPrompt(answer: PromptAnswer): void;
  /**
   * The last directory change the user made here (never a refresh, reconnect, or one made for
   * the Terminal or a linked panel); `null` before the first.
   */
  navigation: Navigation | null;
  /**
   * Shows `path`: absolute, `~`, `~/x`, or relative to home. Only `user` navigations count as
   * the user's (`navigation`, `onNavigate`).
   */
  navigate(path: string, source?: "user" | "terminal" | "linked"): Promise<void>;
  /**
   * Shows a path typed into the path bar: `navigate`, after replacing `$NAME` / `${NAME}` with
   * the variable's value on the Host (as text) when the file system can look them up. An unset
   * variable is the `error` `undefinedVariable` (`details.name`), and nothing is listed.
   */
  goToPath(text: string): Promise<void>;
  /**
   * Typed text narrowing the entries shown (`matchingEntries`); cleared when another directory is
   * shown. It never changes the selection, which file operations act on.
   */
  filter: string;
  setFilter(filter: string): void;
  canGoBack: boolean;
  canGoForward: boolean;
  goBack(): Promise<void>;
  goForward(): Promise<void>;
  up(): Promise<void>;
  refresh(): Promise<void>;
  /** Enters a directory (or a link to one); opens a file (or a link to one) in the user's editor. */
  open(entry: FileEntry): Promise<void>;
  /**
   * Shows an absolute path named in Terminal output: a folder opened, a file selected in its
   * folder. Asked before the SFTP session opens, the panel opens there instead.
   */
  locate(path: string, kind: "file" | "dir"): Promise<void>;
  /**
   * Edits a remote file (or a link to one) in `application` (null: the system default) instead of
   * the one the settings give its type; asks first like `open`.
   */
  openWith(entry: FileEntry, application: string | null): Promise<void>;
  /** Edits the absolute file `path` (`size` bytes), asking first when it is over the size limit. */
  editPath(path: string, size: number): Promise<void>;
  /** Files opened in the user's editor, uploaded on every save; oldest first. */
  edits: RemoteEditItem[];
  /** A file `open` asks about before editing it; the dialog may download it instead. */
  editQuestion: EditQuestion | null;
  /** `open` edits the asked-about file even though it looks binary; `cancel` drops the question. */
  answerEditQuestion(answer: "open" | "cancel"): Promise<void>;
  /** Resolves the selected conflicting edit after the user chooses how to proceed. */
  resolveEditConflict(key: RemoteEditKey, action: EditConflictAction): Promise<boolean>;
  /** Uploads a failed edit again, or opens again one that could not be opened. */
  retryEdit(key: RemoteEditKey): Promise<void>;
  /**
   * "Save with sudo" for an edit whose upload was refused (`RemoteEditItem.sudo`): one upload
   * through a one-off elevated session, sudo's password asked in `sudoPrompt`.
   */
  saveEditWithSudo(key: RemoteEditKey): Promise<void>;
  /** Whether "Save with sudo" can run here (the API has it). */
  canSaveWithSudo: boolean;
  /** Releases this pane’s edit. Its last pane stops uploads and deletes the temp copy. */
  closeEdit(key: RemoteEditKey): void;
  /** `order` is the names as displayed, for Shift-click ranges. */
  select(name: string, mode: SelectMode, order: readonly string[]): void;
  // File operations act on entries of `path` by name. Each refreshes the listing and resolves with
  // why it failed (`null` on success). Failures leave the listing’s `error` alone.
  /** Creates the folder `name` and selects it. */
  createFolder(name: string): Promise<CommandError | null>;
  /** Creates the empty file `name` without replacing an entry and selects it. */
  createFile(name: string): Promise<CommandError | null>;
  /** Renames `name` to `newName` (never over an existing entry) and selects it. */
  rename(name: string, newName: string): Promise<CommandError | null>;
  /** Creates the symlink `name` in the folder shown, pointing to `target` (stored as typed), and selects it. */
  createSymlink(target: string, name: string): Promise<CommandError | null>;
  /** Packs selected entries into a new tar.gz or zip (by `archive`'s extension) in the directory where the dialog opened. */
  compress(directory: string, names: readonly string[], archive: string): Promise<CommandError | null>;
  /** Expands a single archive into a new sibling folder (one compressed file: a new sibling file). */
  extractArchive(directory: string, archive: string): Promise<CommandError | null>;
  /** This panel's cut entries, kept while browsing elsewhere on its Host. */
  cut: FileMove | null;
  moving: boolean;
  moveFailures: MoveFailure[];
  cutEntries(names: readonly string[]): void;
  clearCut(): void;
  /** Moves the cut entries into the current directory, keeping only failures available to retry. */
  pasteCutEntries(): Promise<MoveFailure[]>;
  /** Moves dragged entries into a folder in their listing. Other drop targets are ignored. */
  dropIntoFolder(source: FileMove, folder: string): Promise<MoveFailure[]>;
  /** The API copies on the Host, so a copy can be pasted into another folder of the same Host. */
  canCopy: boolean;
  copying: boolean;
  /** Copies that failed in the last paste; the rest were made. */
  copyFailures: MoveFailure[];
  clearCopyFailures(): void;
  /**
   * Copies absolute paths of this Host into the folder shown (by the Host where it can), never
   * over an entry: a copy into its own folder takes the first free `name (n)`. Selects the copies.
   */
  pasteCopies(paths: readonly string[]): Promise<MoveFailure[]>;
  /** A move (cut and paste, or a drop) in an elevated panel waiting for the user's yes. */
  moveQuestion: { names: readonly string[]; destination: string } | null;
  /** Runs the asked-about move (`true`) or drops it. */
  answerMoveQuestion(confirm: boolean): void;
  clearMoveFailures(): void;
  /** Refreshes an affected directory when it is shown by this panel. */
  refreshAfterMove(directories: readonly string[]): Promise<void>;
  /** How many entries deleting `names` removes, folders' contents included. */
  countForDelete(names: readonly string[]): Promise<{ count: number } | { error: CommandError }>;
  /** Deletes `names`, folders with everything in them. */
  remove(names: readonly string[]): Promise<CommandError | null>;
  /** Edits permissions in the directory where the dialog opened. */
  setPermissions(directory: string, name: string, change: PermissionChange): Promise<CommandError | null>;
  /** On-demand folder sizes in the directory shown, keyed by entry name. */
  folderSizes: ReadonlyMap<string, FolderSize>;
  calculateFolderSize(name: string): Promise<void>;
  cancelFolderSize(name: string): void;
  search: NameSearch | null;
  searchNames(query: string, mode: NameSearchMode): Promise<void>;
  cancelSearch(): void;
  clearSearch(): void;
  /** The result selected by a search, including a hidden entry while it remains selected. */
  revealedName: string | null;
  revealSearchMatch(match: NameMatch): Promise<void>;
  /**
   * The preview beside the list is shown (in memory, per panel). Only when the API can read
   * files (`readFile`); `togglePreview` does nothing otherwise.
   */
  previewOpen: boolean;
  /** The API can read files, so the preview is offered at all. */
  canPreview: boolean;
  /** What the preview shows: the one selected file, `null` while none is (or the preview is closed). */
  preview: FilePreview | null;
  togglePreview(): void;
  /**
   * The whole file `path` (absolute) through the open session, as the preview reads it; rejects
   * with `notOpen` while none is open or the API cannot read files (`canPreview` is false).
   */
  read(path: string): Promise<Uint8Array>;
  /**
   * Compares the local folder `localPath` with this panel's folder `path` (absolute) through the
   * open session; `null` once `signal` aborts. Rejects with `notOpen` while none is open or the
   * API cannot compare folders.
   */
  compareFolders(localPath: string, path: string, signal: AbortSignal, onProgress: (compared: number) => void): Promise<FolderComparison | null>;
  /**
   * The names of `uid` / `gid` and the free space where the entry `name` of the folder
   * `directory` (absolute; the one the dialog opened on) lives, for the Properties dialog; each
   * `null` when the server cannot say (or on failure).
   */
  properties(directory: string, name: string, uid: number | null, gid: number | null): Promise<FileProperties>;
  /** The API can work out checksums, so Properties offers one. */
  canChecksum: boolean;
  /**
   * The SHA-256 of the entry `name` of the folder `directory` (absolute); `null` once `signal`
   * aborts. Rejects with the `CommandError`, or `notOpen` while none is open or the API has no
   * checksums.
   */
  checksum(directory: string, name: string, signal: AbortSignal): Promise<FileChecksum | null>;
  /** At most one auto-upload per panel; `null` while off. */
  autoUpload: AutoUploadState | null;
  /** The API can auto-upload, so it is offered at all. */
  canAutoUpload: boolean;
  /**
   * Turns on auto-upload of the local folder `localPath` into the folder shown, replacing the
   * one running. Resolves with why it did not start: `notOpen`, or `autoUploadElevated` in a
   * panel opened with sudo (changes are never written as root unasked).
   */
  startAutoUpload(localPath: string, host: TransferHost): Promise<CommandError | null>;
  /** Turns a stopped auto-upload on again, with the same folders. */
  restartAutoUpload(host: TransferHost): Promise<CommandError | null>;
  /** Turns auto-upload off (or forgets a stopped one). */
  stopAutoUpload(): void;
  /** Closes the SFTP session (the Connection dropped, or the pane closed); keeps the path for `connect`. Edits stay open. Stops auto-upload. */
  disconnect(): void;
  /** The pane closed: disconnects and closes every edit. */
  dispose(): void;
}

/** What SFTP supports. */
const allCapabilities: FsCapabilities = {
  rename: true,
  permissions: true,
  search: true,
  archive: true,
  resume: true,
  packed: true,
  environment: true,
  symlink: true,
};
const notOpen: CommandError = { kind: "notOpen", message: "the File panel is not open" };
const unsupported = (operation: keyof FsCapabilities): CommandError =>
  ({ kind: "unsupported", message: `this file system does not support ${operation}` });

/**
 * One File panel's state: the SFTP session over its Host's Connection, the directory shown
 * and the selection. Actions never reject; failures land in `error`.
 */
/** `startPath` is where it opens the first time (the Host's default directory); home if absent or gone. */
export function createFileBrowserStore(
  api: FilesApi,
  hostId: HostId,
  startPath?: string | null,
  local?: { openPath(path: string): Promise<void>; windows: boolean },
  editsForPanel = createSharedRemoteEdits(api),
  refreshHostAfterMove?: (directories: readonly string[]) => Promise<void>,
  onNavigate?: (path: string) => void,
  /** Whether the Host has Elevated file access on (asked at each open). */
  elevation?: () => boolean,
): StoreApi<FileBrowserState> {
  let fsId: FsId | null = null;
  /** "Open as user" was chosen: ordinary sessions until the panel closes. */
  let asUser = false;
  let answerSudo: ((answer: PromptAnswer) => void) | null = null;
  let answerMove: ((confirm: boolean) => void) | null = null;
  let opening: Promise<void> | null = null;
  /** Bumped by `disconnect`, so an open that finishes afterwards is closed again. */
  let openGeneration = 0;
  /** Bumped by each listing request; only the latest one is shown. */
  let request = 0;
  let listingNavigation = false;
  const pendingMoveRefresh = new Set<string>();
  const folderSizeScans = new Map<string, AbortController>();
  let nameScan: AbortController | null = null;
  let anchor: string | null = null;
  /** Where `locate` asked to go while the session was not open yet. */
  let located: { path: string; selectName?: string } | null = null;
  /** Only successful listings enter history, using the canonical paths returned by the filesystem. */
  const history: string[] = [];
  let historyIndex = -1;

  /** The running auto-upload's id once started; a new start or a stop bumps `autoUploadRun`. */
  let autoUploadId: AutoUploadId | null = null;
  let autoUploadRun = 0;

  /** The file the preview shows or reads, as `path`, size and time; a change reads it again. */
  let previewKey: string | null = null;

  return createStore<FileBrowserState>()((set, get, storeApi) => {
    /** Keeps `preview` on the one selected file while the preview is open. */
    const followSelection = () => {
      const { previewOpen, phase, path, entries, selection } = get();
      const target = previewOpen && phase === "open" ? previewTarget(path, entries, selection) : null;
      const key = target && `${target.path}\0${target.entry.size}\0${target.entry.modified}`;
      if (key === previewKey) return;
      previewKey = key;
      if (!target) {
        if (get().preview !== null) set({ preview: null });
        return;
      }
      const { path: file, entry: { name, size, kind } } = target;
      const read = api.readFile;
      const id = fsId;
      if (kind === "file" && size > maxPreviewSize) {
        set({ preview: { state: "tooLarge", path: file, name } });
        return;
      }
      if (!read || id === null) return;
      set({ preview: { state: "loading", path: file, name } });
      read(id, file).then(
        (bytes) => previewOf(file, name, bytes),
        (failure: unknown) => failedPreview(file, name, failure),
      ).then((preview) => {
        if (previewKey === key) set({ preview });
      });
    };
    storeApi.subscribe(followSelection);

    /** Ends the running auto-upload (if any); `stopped` keeps it shown as stopped for that reason. */
    const endAutoUpload = (stopped?: AutoUploadStop) => {
      autoUploadRun += 1;
      if (autoUploadId !== null) void api.stopAutoUpload?.(autoUploadId).catch(() => {});
      autoUploadId = null;
      const current = get().autoUpload;
      if (!current) return;
      set({
        autoUpload: stopped && current.state !== "stopped"
          ? { state: "stopped", localPath: current.localPath, remotePath: current.remotePath, reason: stopped,
            report: current.state === "on" ? current.report : { uploaded: 0, renamed: 0, skippedDeletes: 0 } }
          : null,
      });
    };

    const beginAutoUpload = async (localPath: string, remotePath: string, host: TransferHost): Promise<CommandError | null> => {
      const start = api.startAutoUpload;
      if (!start || fsId === null || get().phase !== "open") return notOpen;
      if (get().elevatedFs !== null) {
        return { kind: "autoUploadElevated", message: "auto-upload is not available in a File panel opened with sudo" };
      }
      endAutoUpload();
      const mine = autoUploadRun;
      set({ autoUpload: { state: "starting", localPath, remotePath } });
      const report = (report: AutoUploadReport) => {
        if (mine !== autoUploadRun) return;
        if (report.stopped) {
          autoUploadRun += 1;
          autoUploadId = null;
          set({ autoUpload: { state: "stopped", localPath, remotePath, report, reason: report.stopped } });
        } else {
          set({ autoUpload: { state: "on", localPath, remotePath, report } });
        }
      };
      try {
        const id = await start(host, localPath, remotePath, report);
        if (mine !== autoUploadRun) {
          void api.stopAutoUpload?.(id).catch(() => {});
          return null;
        }
        autoUploadId = id;
        if (get().autoUpload?.state === "starting") {
          set({ autoUpload: { state: "on", localPath, remotePath, report: { uploaded: 0, renamed: 0, skippedDeletes: 0 } } });
        }
        return null;
      } catch (failure) {
        if (mine === autoUploadRun) set({ autoUpload: null });
        return readCommandError(failure);
      }
    };

    const stopFolderSize = (name: string) => {
      folderSizeScans.get(name)?.abort();
      folderSizeScans.delete(name);
    };

    const retainFolderSizes = (entries: FileEntry[]) => {
      const current = get().folderSizes;
      if (current.size === 0) return current;
      const folders = new Set(entries.filter(({ kind }) => kind === "dir").map(({ name }) => name));
      return new Map([...current].filter(([name]) => {
        if (folders.has(name)) return true;
        stopFolderSize(name);
        return false;
      }));
    };

    const showFolderSize = (name: string, size: FolderSize | null) => {
      const folderSizes = new Map(get().folderSizes);
      if (size === null) folderSizes.delete(name);
      else folderSizes.set(name, size);
      set({ folderSizes });
    };

    const stopSearch = () => {
      nameScan?.abort();
      nameScan = null;
    };

    const list = async (
      path: string,
      keepSelection: boolean,
      { targetIndex, preserveError = false, selectName, userNavigation = false, entered }: {
        targetIndex?: number;
        preserveError?: boolean;
        selectName?: string;
        userNavigation?: boolean;
        entered?: string;
      } = {},
    ) => {
      if (fsId === null) return;
      const mine = ++request;
      listingNavigation = !keepSelection;
      if (listingNavigation) stopSearch();
      set({ loading: true, ...(listingNavigation ? { search: null } : {}) });
      try {
        const listing = await api.listFiles(fsId, path);
        if (mine !== request) return;
        const names = new Set(listing.entries.map((e) => e.name));
        const previous = get().path;
        const samePath = listing.path === previous;
        const revealedName = selectName && names.has(selectName) ? selectName : null;
        const missingMatch = selectName !== undefined && revealedName === null;
        const selection = revealedName !== null
          ? new Set([revealedName])
          : keepSelection && samePath ? new Set([...get().selection].filter((n) => names.has(n))) : new Set<string>();
        if (revealedName !== null) anchor = revealedName;
        if (!selection.has(anchor ?? "")) anchor = null;
        if (targetIndex !== undefined) {
          historyIndex = targetIndex;
          history[historyIndex] = listing.path;
        } else if (!samePath) {
          historyIndex += 1;
          history.splice(historyIndex, history.length - historyIndex, listing.path);
        }
        set({
          path: listing.path,
          entries: listing.entries,
          ...(samePath ? {} : { filter: "" }),
          folderSizes: retainFolderSizes(samePath ? listing.entries : []),
          selection,
          revealedName: revealedName ?? (keepSelection && samePath ? get().revealedName : null),
          loading: false,
          ...(preserveError ? {} : {
            error: missingMatch
              ? { kind: "notFound", message: "", details: { path: childPath(listing.path, selectName) } }
              : null,
          }),
          canGoBack: historyIndex > 0,
          canGoForward: historyIndex < history.length - 1,
          ...(userNavigation && !samePath
            ? { navigation: { from: previous, to: listing.path, ...(entered === undefined ? {} : { entered }) } }
            : {}),
        });
        if (userNavigation && !samePath && !missingMatch) onNavigate?.(listing.path);
      } catch (e) {
        if (mine !== request) return;
        set({ loading: false, ...(preserveError ? {} : { error: readCommandError(e) }) });
      } finally {
        if (mine === request && pendingMoveRefresh.size > 0) {
          const current = get().path;
          const refresh = current !== null && pendingMoveRefresh.has(current);
          pendingMoveRefresh.clear();
          if (refresh) await list(current, true, { preserveError: true });
        }
      }
    };

    const traverse = async (step: -1 | 1) => {
      const targetIndex = historyIndex + step;
      const target = history[targetIndex];
      if (target !== undefined) await list(target, false, { targetIndex, userNavigation: true });
    };

    /** Asks sudo's password in `sudoPrompt` while `current()` holds; refuses otherwise. */
    const sudoQuestion = (current: () => boolean) => (prompt: ConnectPrompt) => new Promise<PromptAnswer>((resolve) => {
      if (prompt.type !== "sudoPassword" || !current()) return resolve(refusal(prompt));
      answerSudo?.(refusal(prompt));
      answerSudo = resolve;
      set({ sudoPrompt: prompt });
    });

    const remoteEdits = editsForPanel(hostId, (item) => {
      const { key, path, name, error } = item;
      const edits = get().edits;
      if (item.status === "openFailed" && (error?.kind === "tooLarge" || error?.kind === "binary")) {
        remoteEdits.release(key);
        const application = item.application === undefined ? {} : { application: item.application };
        set({ edits: edits.filter((e) => e.key !== key), editQuestion: { path, name, reason: error.kind, ...application } });
      } else {
        const next = edits.slice();
        const index = next.findIndex((edit) => edit.key === key);
        if (index === -1) next.push(item);
        else next[index] = item;
        set({ edits: next });
      }
    });

    /** Runs an operation on the open session, then refreshes (also after a partial failure). */
    const operate = async (
      run: (id: FsId, dir: string) => Promise<void>,
      { select, directory }: { select?: string; directory?: string } = {},
    ): Promise<CommandError | null> => {
      const dir = directory ?? get().path;
      if (fsId === null || dir === null) return notOpen;
      const generation = openGeneration;
      let failure: CommandError | null = null;
      try {
        await run(fsId, dir);
      } catch (e) {
        failure = readCommandError(e);
      }
      // Leave a newer Connection or pending navigation in charge of the listing.
      const stillHere = () =>
        generation === openGeneration && get().path === dir && !(listingNavigation && get().loading);
      if (stillHere()) await list(dir, true, { preserveError: failure !== null });
      if (failure === null && select !== undefined && stillHere() && get().entries.some((e) => e.name === select)) {
        anchor = select;
        set({ selection: new Set([select]) });
      }
      return failure;
    };

    const invalidName = (name: string): CommandError | null =>
      local?.windows && (
        /[\\:<>|?*"]/.test(name) ||
        /[. ]$/.test(name) ||
        /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?: *\.|$)/i.test(name)
      )
        ? { kind: "invalidName", message: name }
        : null;

    /** Moving as root asks first (ADR 0005); an ordinary panel moves at once. */
    const move = async (source: FileMove, destination: string, folderLink = false): Promise<MoveFailure[]> => {
      if (get().elevatedFs === null || source.names.length === 0) return moveNow(source, destination, folderLink);
      answerMove?.(false);
      const confirmed = await new Promise<boolean>((resolve) => {
        answerMove = resolve;
        set({ moveQuestion: { names: source.names, destination } });
      });
      return confirmed ? moveNow(source, destination, folderLink) : [];
    };

    const moveNow = async (source: FileMove, destination: string, folderLink = false): Promise<MoveFailure[]> => {
      const id = fsId;
      if (id === null || get().moving || source.names.length === 0 || !get().capabilities.rename) return [];
      const generation = openGeneration;
      set({ moving: true, moveFailures: [] });
      const failures: MoveFailure[] = [];
      for (const name of source.names) {
        const from = childPath(source.directory, name);
        try {
          if (generation !== openGeneration) throw notOpen;
          if (destination === from || destination.startsWith(childPath(from, ""))) {
            throw { kind: "moveIntoSelf", message: "cannot move an entry into itself" } satisfies CommandError;
          }
          await api.renameFile(id, from, childPath(destination, name));
        } catch (error) {
          failures.push({ name, error: readCommandError(error) });
        }
      }
      // Resolve folder links for refresh only. Rename must use the exact row path.
      const targetPath = folderLink && generation === openGeneration && destination === destination.trim()
        ? await api.listFiles(id, destination).then((listing) => listing.path, () => destination)
        : destination;
      const refresh = refreshHostAfterMove ?? get().refreshAfterMove;
      await refresh([source.directory, targetPath]);
      set({
        moving: false,
        moveFailures: failures,
        ...(get().cut === source
          ? { cut: failures.length ? { directory: source.directory, names: failures.map(({ name }) => name) } : null }
          : {}),
      });
      return failures;
    };

    return {
      phase: "closed",
      elevatedFs: null,
      elevationFailed: false,
      sudoPrompt: null,
      capabilities: allCapabilities,
      archiveTools: null,
      edits: [],
      editQuestion: null,
      path: null,
      navigation: null,
      entries: [],
      loading: false,
      error: null,
      selection: new Set(),
      canGoBack: false,
      canGoForward: false,
      cut: null,
      moving: false,
      moveFailures: [],
      canCopy: api.copyEntry !== undefined,
      copying: false,
      copyFailures: [],
      moveQuestion: null,
      folderSizes: new Map(),
      search: null,
      revealedName: null,
      filter: "",
      previewOpen: false,
      canPreview: api.readFile !== undefined,
      preview: null,

      togglePreview() {
        if (api.readFile) set({ previewOpen: !get().previewOpen });
      },

      read(path) {
        return api.readFile && fsId !== null ? api.readFile(fsId, path) : Promise.reject(notOpen);
      },

      async properties(directory, name, uid, gid) {
        const unknown: FileProperties = { owner: null, group: null, disk: null };
        if (!api.fileProperties || fsId === null) return unknown;
        try {
          return await api.fileProperties(fsId, childPath(directory, name), uid, gid);
        } catch {
          return unknown;
        }
      },

      canChecksum: api.fileChecksum !== undefined,

      checksum(directory, name, signal) {
        return api.fileChecksum && fsId !== null
          ? api.fileChecksum(fsId, childPath(directory, name), signal)
          : Promise.reject(notOpen);
      },

      compareFolders(localPath, path, signal, onProgress) {
        return api.compareFolders && fsId !== null
          ? api.compareFolders(fsId, localPath, path, signal, onProgress)
          : Promise.reject(notOpen);
      },

      filePromise(directory, names) {
        const { path, entries } = get();
        if (local || fsId === null || directory !== path || names.length !== 1) return null;
        const entry = entries.find(({ name }) => name === names[0]);
        if (entry?.kind !== "file") return null;
        return { id: fsId, directory, name: entry.name, size: entry.sizeUnknown ? null : entry.size, modified: entry.modified };
      },

      connect() {
        if (get().phase === "open") return Promise.resolve();
        opening ??= (async () => {
          const mine = openGeneration;
          set({ phase: "opening", error: null, elevationFailed: false });
          const elevate = !asUser && api.openElevatedFiles !== undefined && (elevation?.() ?? false);
          const askSudo = sudoQuestion(() => mine === openGeneration);
          try {
            const id = elevate && api.openElevatedFiles ? await api.openElevatedFiles(hostId, askSudo) : await api.openFiles(hostId);
            let capabilities = allCapabilities;
            try {
              if (api.fileCapabilities) capabilities = await api.fileCapabilities(id);
            } catch (e) {
              void api.closeFiles(id).catch(() => {});
              throw e;
            }
            if (mine !== openGeneration) {
              void api.closeFiles(id).catch(() => {});
              return;
            }
            fsId = id;
            set({ phase: "open", capabilities, archiveTools: null, elevatedFs: elevate ? id : null });
            if (capabilities.archive && api.archiveTools) {
              void api.archiveTools(id).then(
                (archiveTools) => { if (mine === openGeneration) set({ archiveTools: archiveTools ?? null }); },
                () => {},
              );
            }
            const first = get().path === null;
            const target = located;
            located = null;
            if (target) await list(target.path, false, { selectName: target.selectName, userNavigation: true });
            else await list(get().path ?? startPath ?? "", true);
            const missing = get().error?.kind === "notFound" || get().error?.kind === "notADirectory";
            if (mine === openGeneration && ((first && startPath && get().path === null) || (!first && missing))) {
              await list("", true);
            }
          } catch (e) {
            if (mine === openGeneration) {
              const error = readCommandError(e);
              // A Connection that went away is no failed elevation: the next one opens by itself.
              set({ phase: "closed", error, elevationFailed: elevate && error.kind !== "notConnected" });
            }
          } finally {
            if (mine === openGeneration) {
              opening = null;
              if (get().sudoPrompt !== null) set({ sudoPrompt: null });
            }
          }
        })();
        return opening;
      },

      retryElevation() {
        set({ elevationFailed: false });
        return get().connect();
      },

      openAsUser() {
        asUser = true;
        set({ elevationFailed: false });
        return get().connect();
      },

      answerSudoPrompt(answer) {
        const resolve = answerSudo;
        answerSudo = null;
        set({ sudoPrompt: null });
        resolve?.(answer);
      },

      navigate: (path, source = "user") => list(path, false, { userNavigation: source === "user" }),
      async goToPath(text) {
        const id = fsId;
        const lookup = api.environmentVariable;
        const names = id !== null && lookup && get().capabilities.environment ? pathVariables(text) : [];
        if (id === null || !lookup || names.length === 0) return list(text, false, { userNavigation: true });
        // Any listing started meanwhile (another path, a refresh, a disconnect) wins over this one.
        const mine = request;
        set({ loading: true });
        let values: (string | null)[];
        try {
          values = await Promise.all(names.map((name) => lookup(id, name)));
        } catch (e) {
          if (mine === request) set({ loading: false, error: readCommandError(e) });
          return;
        }
        if (mine !== request) return;
        const unset = names.find((_, index) => values[index] === null);
        if (unset !== undefined) {
          set({ loading: false, error: { kind: "undefinedVariable", message: unset, details: { name: unset } } });
          return;
        }
        await list(expandPathVariables(text, new Map(names.map((name, index) => [name, values[index]!]))), false, {
          userNavigation: true,
        });
      },
      setFilter: (filter) => set({ filter }),
      goBack: () => traverse(-1),
      goForward: () => traverse(1),
      up: () => {
        const path = get().path ?? "/";
        return list(local ? childPath(path, "..") : parentPath(path), false, { userNavigation: true });
      },
      refresh: () => list(get().path ?? "", true),
      async open(entry) {
        const dir = get().path;
        if (dir === null) return;
        const path = childPath(dir, entry.name);
        if (isDirLike(entry)) await list(path, false, { userNavigation: true, entered: entry.name });
        else if (local && isFileLike(entry)) {
          try {
            await local.openPath(path);
          } catch (e) {
            if (get().path === dir) set({ error: readCommandError(e) });
          }
        } else if (entry.kind === "file" && entry.size > maxEditSize && !remoteEdits.isOpen(path, get().elevatedFs)) {
          set({ editQuestion: { path, name: entry.name, reason: "tooLarge" } });
        } else if (isFileLike(entry)) await remoteEdits.open(path, { elevatedFs: get().elevatedFs });
      },

      async openWith(entry, application) {
        const dir = get().path;
        if (dir === null || local || !isFileLike(entry)) return;
        const path = childPath(dir, entry.name);
        if (entry.kind === "file" && entry.size > maxEditSize && !remoteEdits.isOpen(path, get().elevatedFs)) {
          set({ editQuestion: { path, name: entry.name, reason: "tooLarge" } });
        } else await remoteEdits.open(path, { application, elevatedFs: get().elevatedFs });
      },

      locate(path, kind) {
        const target = kind === "dir" ? { path } : { path: parentPath(path), selectName: path.slice(path.lastIndexOf("/") + 1) };
        if (fsId === null) {
          located = target;
          return Promise.resolve();
        }
        return list(target.path, false, { selectName: target.selectName, userNavigation: true });
      },

      async editPath(path, size) {
        if (size > maxEditSize && !remoteEdits.isOpen(path, get().elevatedFs)) {
          set({ editQuestion: { path, name: path.slice(path.lastIndexOf("/") + 1), reason: "tooLarge" } });
        } else await remoteEdits.open(path, { elevatedFs: get().elevatedFs });
      },

      async answerEditQuestion(answer) {
        const question = get().editQuestion;
        set({ editQuestion: null });
        if (answer === "open" && question?.reason === "binary") {
          await remoteEdits.open(question.path, { allowBinary: true, application: question.application, elevatedFs: get().elevatedFs });
        }
      },

      resolveEditConflict: remoteEdits.resolveConflict,
      retryEdit: remoteEdits.retry,
      saveEditWithSudo: (key) => remoteEdits.saveWithSudo(key, sudoQuestion(() => true)),
      canSaveWithSudo: api.saveRemoteEditWithSudo !== undefined,
      closeEdit(key) {
        remoteEdits.release(key);
        set({ edits: get().edits.filter((e) => e.key !== key) });
      },

      select(name, mode, order) {
        const current = get().selection;
        if (mode === "toggle") {
          const next = new Set(current);
          if (!next.delete(name)) next.add(name);
          anchor = name;
          set({ selection: next });
          return;
        }
        if (mode === "range" && anchor !== null) {
          const from = order.indexOf(anchor);
          const to = order.indexOf(name);
          if (from >= 0 && to >= 0) {
            const [lo, hi] = from < to ? [from, to] : [to, from];
            set({ selection: new Set(order.slice(lo, hi + 1)) });
            return;
          }
        }
        anchor = name;
        set({ selection: new Set([name]) });
      },

      createFolder: async (name) => invalidName(name) ?? operate((id, dir) => api.createDir(id, childPath(dir, name)), { select: name }),
      createFile: async (name) =>
        invalidName(name) ?? operate((id, dir) => api.createEmptyFile(id, childPath(dir, name)), { select: name }),
      rename: async (name, newName) => !get().capabilities.rename ? unsupported("rename") :
        invalidName(newName) ?? operate((id, dir) => api.renameFile(id, childPath(dir, name), childPath(dir, newName)), { select: newName }),
      createSymlink: async (target, name) => !get().capabilities.symlink || api.createSymlink === undefined ? unsupported("symlink") :
        invalidName(name) ?? operate((id, dir) => api.createSymlink!(id, target, childPath(dir, name)), { select: name }),
      compress: async (directory, names, archive) => !get().capabilities.archive ? unsupported("archive") :
        operate((id, dir) => api.compressFiles(id, dir, names, archive), { directory, select: archive }),
      extractArchive: async (directory, archive) => !get().capabilities.archive ? unsupported("archive") :
        operate((id, dir) => api.extractArchive(id, dir, archive), {
          directory,
          select: extractTarget(archive)?.name,
        }),
      cutEntries(names) {
        const { path, moving } = get();
        if (fsId !== null && path !== null && !moving && names.length > 0 && get().capabilities.rename) {
          set({ cut: { directory: path, names: [...names] } });
        }
      },
      clearCut: () => set({ cut: null }),
      clearCopyFailures: () => set({ copyFailures: [] }),
      async pasteCopies(paths) {
        const id = fsId;
        const { path, copying } = get();
        const copyEntry = api.copyEntry;
        if (id === null || path === null || copying || paths.length === 0 || !copyEntry) return [];
        const generation = openGeneration;
        set({ copying: true, copyFailures: [] });
        const taken = new Set(get().entries.map(({ name }) => name));
        const failures: MoveFailure[] = [];
        const copied: string[] = [];
        for (const from of paths) {
          const name = baseName(from);
          try {
            if (generation !== openGeneration) throw notOpen;
            if (path === from || path.startsWith(childPath(from, ""))) {
              throw { kind: "copyIntoItself", message: "cannot copy a folder into itself" } satisfies CommandError;
            }
            const target = parentPath(from) === path ? freeName(name, taken) : name;
            await copyEntry(id, from, childPath(path, target));
            taken.add(target);
            copied.push(target);
          } catch (error) {
            failures.push({ name, error: readCommandError(error) });
          }
        }
        if (generation === openGeneration && get().path === path) {
          await list(path, true);
          const shownNames = new Set(get().entries.map(({ name }) => name));
          const selected = copied.filter((name) => shownNames.has(name));
          if (selected.length > 0) {
            anchor = selected[selected.length - 1]!;
            set({ selection: new Set(selected) });
          }
        }
        set({ copying: false, copyFailures: failures });
        return failures;
      },
      async pasteCutEntries() {
        const { path, cut, moving } = get();
        if (fsId === null || path === null || cut === null || path === cut.directory || moving) return [];
        return move(cut, path);
      },
      async dropIntoFolder(source, folder) {
        const { path, entries } = get();
        if (path === null || path !== source.directory) return [];
        const entry = entries.find(({ name }) => name === folder);
        return entry && isDirLike(entry) ? move(source, childPath(path, folder), entry.kind === "symlink") : [];
      },
      clearMoveFailures: () => set({ moveFailures: [] }),
      answerMoveQuestion(confirm) {
        const resolve = answerMove;
        answerMove = null;
        set({ moveQuestion: null });
        resolve?.(confirm);
      },
      async refreshAfterMove(directories) {
        if (fsId === null) return;
        const { path, loading } = get();
        if (loading && listingNavigation) {
          for (const directory of directories) pendingMoveRefresh.add(directory);
        } else if (path !== null && directories.includes(path)) {
          await list(path, true, { preserveError: true });
        }
      },
      async countForDelete(names) {
        const dir = get().path;
        if (fsId === null || dir === null) return { error: notOpen };
        try {
          return { count: await api.countFiles(fsId, names.map((n) => childPath(dir, n))) };
        } catch (e) {
          return { error: readCommandError(e) };
        }
      },
      remove: (names) => operate((id, dir) => api.deleteFiles(id, names.map((n) => childPath(dir, n)))),
      setPermissions: async (directory, name, change) => !get().capabilities.permissions ? unsupported("permissions") :
        operate((id, dir) => api.chmodFile(id, childPath(dir, name), change), { directory }),
      async calculateFolderSize(name) {
        const { path, entries } = get();
        const id = fsId;
        if (local || id === null || path === null || folderSizeScans.has(name) ||
          !entries.some((entry) => entry.name === name && entry.kind === "dir")) return;

        const scan = new AbortController();
        folderSizeScans.set(name, scan);
        showFolderSize(name, { state: "calculating" });
        let size: FolderSize | null;
        try {
          const bytes = await api.folderSize(id, childPath(path, name), scan.signal);
          size = bytes === null ? null : { state: "complete", bytes };
        } catch (error) {
          size = { state: "failed", error: readCommandError(error) };
        }
        if (scan.signal.aborted) return;
        folderSizeScans.delete(name);
        showFolderSize(name, size);
      },
      cancelFolderSize(name) {
        if (!folderSizeScans.has(name)) return;
        stopFolderSize(name);
        showFolderSize(name, null);
      },
      async searchNames(query, mode) {
        const { path, loading, phase } = get();
        const id = fsId;
        if (local || phase !== "open" || id === null || path === null || (loading && listingNavigation) || query === "" ||
          !get().capabilities.search) return;
        stopSearch();
        const scan = new AbortController();
        nameScan = scan;
        set({ search: { state: "running" } });
        let search: NameSearch;
        try {
          const result = await api.searchNames(id, path, query, mode, scan.signal);
          search = result ? { state: "complete", result } : { state: "cancelled" };
        } catch (error) {
          search = { state: "failed", error: readCommandError(error) };
        }
        if (nameScan === scan) {
          nameScan = null;
          set({ search });
        }
      },
      cancelSearch() {
        if (nameScan === null) return;
        stopSearch();
        set({ search: { state: "cancelled" } });
      },
      clearSearch() {
        stopSearch();
        if (get().search !== null) set({ search: null });
      },
      revealSearchMatch: ({ parent, name }) => list(parent, false, { selectName: name, userNavigation: true }),

      autoUpload: null,
      canAutoUpload: api.startAutoUpload !== undefined,
      startAutoUpload(localPath, host) {
        const path = get().path;
        return path === null ? Promise.resolve(notOpen) : beginAutoUpload(localPath, path, host);
      },
      restartAutoUpload(host) {
        const current = get().autoUpload;
        return current ? beginAutoUpload(current.localPath, current.remotePath, host) : Promise.resolve(notOpen);
      },
      stopAutoUpload() {
        endAutoUpload();
      },

      disconnect() {
        endAutoUpload("connectionLost");
        openGeneration += 1;
        request += 1;
        opening = null;
        pendingMoveRefresh.clear();
        stopSearch();
        const folderSizes = retainFolderSizes([]);
        if (fsId !== null) void api.closeFiles(fsId).catch(() => {});
        fsId = null;
        const prompt = get().sudoPrompt;
        if (prompt) get().answerSudoPrompt(refusal(prompt));
        if (get().moveQuestion) get().answerMoveQuestion(false);
        set({ phase: "closed", loading: false, folderSizes, search: null, revealedName: null, elevatedFs: null, archiveTools: null });
      },

      dispose() {
        get().disconnect();
        set({ autoUpload: null });
        for (const edit of get().edits) get().closeEdit(edit.key);
      },
    };
  });
}

/**
 * Keeps a File panel in step with its Terminal's Connection: opens SFTP once the Terminal is
 * `connected` and the panel is `shown`, and closes it whenever the Connection is not up. A
 * reconnect (`connected` → `connecting` → `connected`) so drops the old SFTP session and opens a
 * new one on the new Connection, at the same path.
 */
export function followConnection(store: StoreApi<FileBrowserState>, status: ConnectionStatus, shown: boolean) {
  const state = store.getState();
  if (status !== "connected") {
    if (state.phase !== "closed") state.disconnect();
  } else if (shown && !state.elevationFailed) {
    // After a failed elevation only Retry or Open as user opens it: never ask sudo unbidden.
    void state.connect();
  }
}
