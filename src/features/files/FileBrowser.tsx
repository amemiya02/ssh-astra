import { DndContext, PointerSensor, pointerWithin, useDraggable, useDroppable, useSensor, useSensors } from "@dnd-kit/core";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Calculator,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  ClipboardPaste,
  Copy,
  Download,
  File,
  FileArchive,
  FileCode,
  FileDiff,
  FileImage,
  FilePen,
  FilePlay,
  FilePlus,
  Info,
  FileSymlink,
  FileText,
  Folder,
  FolderPlus,
  FolderSymlink,
  FolderOpen,
  History,
  KeyRound,
  Link2,
  LoaderCircle,
  Pencil,
  ScanEye,
  Scissors,
  SquareTerminal,
  TextCursorInput,
  Trash2,
  Upload,
  Search,
  X,
} from "lucide-react";
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/IconButton";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { getResolvedShortcuts, useResolvedShortcuts } from "@/features/workspace/shortcut-settings";
import { matchFileHistoryShortcut, matchFileClipboardShortcut, matchFilePreviewShortcut, matchFileTerminalShortcut, shortcutAriaLabel, shortcutLabel, type ResolvedShortcuts } from "@/features/workspace/shortcuts";
import type { CommandError } from "@/lib/ipc/connect";
import type { ArchiveTools, FileEntry, FilePromise, FsCapabilities } from "@/lib/ipc/files";
import type { HostId } from "@/lib/ipc/hosts";
import type { TransferHost } from "@/lib/ipc/transfers";
import { copyTextWithToast } from "@/features/toasts/copyFeedback";
import { showToast } from "@/features/toasts/toastStore";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import { useSetting } from "@/lib/storage";
import { useVirtualRows } from "@/lib/use-virtual-rows";
import { cn } from "@/lib/utils";
import type { FileBrowserStore } from "./fileBrowsers";
import { FilePreviewPane } from "./FilePreviewPane";
import { OpenWithMenu } from "./OpenWithMenu";
import { fileCompare, sameFile, type CompareFile, type ComparePlace } from "./file-compare";
import type { FileMove, FolderSize, SelectMode } from "./fileBrowserStore";
import { errorText, operationErrorText } from "./fileErrors";
import { FileOperationDialog, MoveFailureDialog, MoveQuestionDialog, type FileOperation } from "./FileOperationDialogs";
import { ElevatedHostContext } from "./elevated-host";
import { FileBookmarks } from "./FileBookmarks";
import { FileNameSearch } from "./FileNameSearch";
import { filesSetting } from "./file-prefs";
import { recentDirectories, recentDirectoriesSetting } from "./recent-directories";
import type { FileTerminal } from "./terminalPaths";
import { useNativeFileDrag, type DragOutSource } from "./useNativeFileDrag";
import { compressFormats, compressTools, extractTarget, missingTool, type ArchiveTool } from "./archive-formats";
import {
  childPath,
  fileIconKind,
  formatPermissions,
  formatSize,
  isDirLike,
  isFileLike,
  matchingEntries,
  nameProblem,
  shownEntries,
  type SortKey,
} from "./fileList";

/** Every row is this tall, so only the rows in view are rendered (directories may hold 10,000+ entries). */
const rowHeight = 26;
const overscan = 8;
/** Minimum widths in rem. The name column takes any extra space. */
const columnWidths: Record<SortKey, number> = { name: 6.5, size: 4.5, modified: 8, permissions: 6 };
const columnGrid = "grid grid-cols-(--file-columns)";

const entryIcons = {
  folder: { Icon: Folder, color: "text-ansi-blue-ink" },
  folderLink: { Icon: FolderSymlink, color: "text-ansi-cyan-ink" },
  fileLink: { Icon: FileSymlink, color: "text-ansi-cyan-ink" },
  archive: { Icon: FileArchive, color: "text-ansi-yellow-ink" },
  image: { Icon: FileImage, color: "text-ansi-magenta-ink" },
  code: { Icon: FileCode, color: "text-ansi-green-ink" },
  media: { Icon: FilePlay, color: "text-ansi-red-ink" },
  document: { Icon: FileText, color: "text-muted-foreground" },
  file: { Icon: File, color: "text-muted-foreground" },
};

export interface FileExchange {
  side: "local" | "remote";
  copy?(paths: string[]): void;
}

interface RemoteClipboard {
  paneId: string;
  copy(paths: string[]): void;
  paste?: () => void;
  onCut(): void;
}

/** The optional File panel entries a file system may lack, in the order the note lists them. */
const limitedEntries = ["rename", "permissions", "search", "archive", "packed", "environment"] as const satisfies readonly (keyof FsCapabilities)[];

export interface FilePanelDropTarget {
  paneId?: string;
  directory?: string;
  folder?: string;
}

/**
 * The path bar and the file table of one File panel. `onDownload` downloads the named
 * entries of the current folder (the row's context menu offers it for the selection).
 * `terminal` is the File panel's own Terminal, which it types paths and `cd` into.
 * `comparePlace` names where the files are, for comparing two text files (offered only with it).
 */
export function FileBrowser({
  store,
  hostName,
  onDownload,
  exchange,
  enableMove = false,
  remoteClipboard,
  bookmarkHostId,
  terminal,
  comparePlace,
  dragOutHost,
}: {
  store: FileBrowserStore;
  hostName: string;
  onDownload?(names: string[]): void;
  exchange?: FileExchange;
  enableMove?: boolean;
  remoteClipboard?: RemoteClipboard;
  bookmarkHostId?: HostId;
  terminal?: FileTerminal;
  comparePlace?: ComparePlace;
  /** The remote Host, for staging a drag out of the Window (ADR 0008). */
  dragOutHost?: TransferHost;
}) {
  const { t, i18n } = useTranslation();
  const path = useStore(store, (s) => s.path);
  const error = useStore(store, (s) => s.error);
  const capabilities = useStore(store, (s) => s.capabilities);
  const remote = exchange?.side !== "local";
  // Moves are renames, so a file system without rename offers no cut, paste or drag move.
  enableMove &&= capabilities.rename;
  const canPaste = useStore(store, (s) => s.cut !== null && s.cut.directory !== s.path && !s.moving);
  const [operation, setOperation] = useState<FileOperation | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const moveFailures = useStore(store, (s) => s.moveFailures);
  const copyFailures = useStore(store, (s) => s.copyFailures);
  const previewOpen = useStore(store, (s) => s.previewOpen);
  const elevated = useStore(store, (s) => s.elevatedFs !== null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const panel = useRef<HTMLDivElement>(null);
  const dragged = useRef<FileMove | undefined>(undefined);
  const nativeDrag = useNativeFileDrag();
  const focusPanel = () => panel.current?.focus({ preventScroll: true });
  const unavailable = remote ? limitedEntries.filter((entry) => !capabilities[entry]) : [];
  const limited = remote && capabilities.limited === true;
  const toggleSearch = !remote || !capabilities.search ? undefined : () => {
    if (searchOpen) focusPanel();
    setSearchOpen(!searchOpen);
  };
  const paste = remoteClipboard?.paste ?? (
    enableMove && canPaste ? () => void store.getState().pasteCutEntries() : undefined
  );
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target;
    if (event.defaultPrevented || event.nativeEvent.isComposing || !(target instanceof Element) ||
      !event.currentTarget.contains(target) || target.closest("input, textarea, select, [contenteditable]")) return;
    if (event.key === "F5" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void store.getState().refresh();
      return;
    }
    const shortcuts = getResolvedShortcuts();
    const { path: shown } = store.getState();
    if (terminal && shown !== null && matchFileTerminalShortcut(event, shortcuts) === "fileTerminalCd") {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) terminal.cd(shown);
      return;
    }
    if (paste && matchFileClipboardShortcut(event, shortcuts) === "filePaste") {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) paste();
      return;
    }
    if (store.getState().canPreview && matchFilePreviewShortcut(event, shortcuts) === "filePreview") {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) store.getState().togglePreview();
      return;
    }
    const command = matchFileHistoryShortcut(event, shortcuts);
    if (!command) return;
    event.preventDefault();
    event.stopPropagation();
    const state = store.getState();
    if (command === "fileBack" ? !state.canGoBack : !state.canGoForward) return;
    // The path bar and table remount on navigation. Keep focus inside the panel.
    focusPanel();
    void (command === "fileBack" ? state.goBack() : state.goForward());
  };
  const browser = (
    <div ref={panel} tabIndex={-1} onKeyDownCapture={onKeyDown}
      className="focus-visible:ring-ring/50 flex h-full flex-col outline-none focus-visible:ring-[3px] focus-visible:ring-inset">
      {/* Sibling keys must differ: PathBar and FileTable sharing the path as key made React keep the old path bar. */}
      <PathBar key={`path:${path ?? ""}`} store={store} focusPanel={focusPanel} onOperation={setOperation}
        searchOpen={searchOpen} onToggleSearch={toggleSearch} bookmarkHostId={bookmarkHostId} />
      {(unavailable.length > 0 || limited) && (
        <p role="note" className="text-muted-foreground px-3 pb-1.5 text-xs">
          {limited && `${t("files.capabilities.limited", { host: hostName })} `}
          {unavailable.length > 0 && t("files.capabilities.unavailable", {
            operations: new Intl.ListFormat(i18n.language, { type: "conjunction" })
              .format(unavailable.map((entry) => t(`files.capabilities.${entry}`))),
          })}
        </p>
      )}
      {error && path !== null && (
        <p role="alert" className="text-destructive px-3 pb-1.5 text-xs">
          {errorText(t, error, hostName)}
        </p>
      )}
      {/* Keyed by path: a new directory starts scrolled to the top with nothing focused. */}
      {path !== null && (
        // The preview sits below the list in a narrow panel and beside it in a wide one.
        <div className="@container flex min-h-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1 flex-col @min-[36rem]:flex-row">
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {searchOpen ? (
        <FileNameSearch store={store} path={path}
          onClose={() => {
            focusPanel();
            setSearchOpen(false);
          }} />
      ) : (
        <FileTable key={`table:${path}`} store={store} path={path}
          onOperation={setOperation} onDownload={onDownload} exchange={exchange}
          enableMove={enableMove} onPaste={paste} remoteClipboard={remoteClipboard} capabilities={capabilities} terminal={terminal}
          comparePlace={comparePlace} dragOutHost={remote ? dragOutHost : undefined} />
      )}
            </div>
            {previewOpen && <FilePreviewPane store={store} hostName={hostName} />}
          </div>
        </div>
      )}
      {operation && (
        <FileOperationDialog
          store={store}
          operation={operation}
          remote={exchange?.side !== "local"}
          onClose={() => setOperation(null)}
        />
      )}
      {enableMove && moveFailures.length > 0 && (
        <MoveFailureDialog failures={moveFailures} onClose={store.getState().clearMoveFailures} />
      )}
      {copyFailures.length > 0 && (
        <MoveFailureDialog failures={copyFailures} copy onClose={store.getState().clearCopyFailures} />
      )}
      <MoveQuestionDialog store={store} />
    </div>
  );
  const marked = <ElevatedHostContext.Provider value={elevated ? hostName : null}>{browser}</ElevatedHostContext.Provider>;
  if (!enableMove || remoteClipboard) return marked;
  return (
    <DndContext sensors={sensors} collisionDetection={pointerWithin}
      onDragStart={(event) => {
        // The source row may scroll out of the virtualized list before the drop.
        dragged.current = event.active.data.current?.move as FileMove | undefined;
        nativeDrag.track(event);
      }}
      onDragCancel={() => { nativeDrag.stop(); dragged.current = undefined; }}
      onDragEnd={(event) => {
        nativeDrag.finish(event);
        const { over } = event;
        const source = dragged.current;
        dragged.current = undefined;
        const folder = over?.data.current?.folder as string | undefined;
        if (source && folder !== undefined) void store.getState().dropIntoFolder(source, folder);
      }}
    >
      {marked}
    </DndContext>
  );
}

/** Split a canonical listing path, keeping POSIX, Windows drive and UNC roots as one segment. */
function pathCrumbs(path: string) {
  const root = path.match(/^(?:\/\/(?:\?\/UNC\/)?[^/]+\/[^/]+\/?|[a-z]:\/|\/)/i)?.[0] ?? "";
  const crumbs = root ? [{ name: root, path: root }] : [];
  let prefix = root;
  for (const name of path.slice(root.length).split("/").filter(Boolean)) {
    prefix = prefix ? childPath(prefix, name) : name;
    crumbs.push({ name, path: prefix });
  }
  return crumbs;
}

function PathBar({ store, focusPanel, onOperation, searchOpen, onToggleSearch, bookmarkHostId }: {
  store: FileBrowserStore;
  focusPanel(): void;
  onOperation(operation: FileOperation): void;
  searchOpen: boolean;
  onToggleSearch?: () => void;
  bookmarkHostId?: HostId;
}) {
  const { t } = useTranslation();
  const path = useStore(store, (s) => s.path);
  const canGoBack = useStore(store, (s) => s.canGoBack);
  const canGoForward = useStore(store, (s) => s.canGoForward);
  const elevated = useStore(store, (s) => s.elevatedFs !== null);
  const [draft, setDraft] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const breadcrumb = useRef<HTMLElement>(null);
  const editing = draft !== null;
  const crumbs = path !== null && !editing ? pathCrumbs(path) : [];
  const shortcuts = useResolvedShortcuts();

  useLayoutEffect(() => {
    if (editing) {
      input.current?.focus();
      input.current?.select();
    } else if (breadcrumb.current) {
      breadcrumb.current.scrollLeft = breadcrumb.current.scrollWidth;
    }
  }, [editing]);

  const navigate = (run: () => Promise<void>) => {
    focusPanel();
    void run();
  };

  return (
    <form
      className="flex shrink-0 items-center gap-1 p-2"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!draft?.trim()) return;
        const editor = input.current;
        await store.getState().goToPath(draft.trim());
        const { error, loading } = store.getState();
        if (error || loading) return;
        if (document.activeElement === editor || (!editor?.isConnected && document.activeElement === document.body)) {
          focusPanel();
        }
        setDraft(null);
      }}
    >
      <div className="flex items-center">
        <IconButton
          type="button" label={t("files.back")} shortcut={shortcutLabel("fileBack", shortcuts)}
          aria-keyshortcuts={canGoBack ? shortcutAriaLabel("fileBack", shortcuts) : undefined} className="size-6" disabled={!canGoBack}
          onClick={() => navigate(store.getState().goBack)}
        >
          <ArrowLeft />
        </IconButton>
        <IconButton
          type="button" label={t("files.forward")} shortcut={shortcutLabel("fileForward", shortcuts)}
          aria-keyshortcuts={canGoForward ? shortcutAriaLabel("fileForward", shortcuts) : undefined} className="size-6" disabled={!canGoForward}
          onClick={() => navigate(store.getState().goForward)}
        >
          <ArrowRight />
        </IconButton>
        <IconButton type="button" label={t("files.up")} className="size-6"
          disabled={path === null || path === "/"}
          onClick={() => navigate(store.getState().up)}
        >
          <ArrowUp />
        </IconButton>
      </div>
      <div className={cn("bg-muted/75 hover:border-border flex h-7 min-w-0 flex-1 items-center rounded-lg border border-[var(--border-subtle)] px-0.5 transition-[background-color,border-color,box-shadow] duration-150",
        editing && "border-ring bg-background focus-within:ring-ring/50 focus-within:ring-[3px]")}
        onBlur={(event) => {
          if (editing && !event.currentTarget.contains(event.relatedTarget)) setDraft(null);
        }}
      >
        {editing ? (
          <>
            <input ref={input} aria-label={t("files.path")} value={draft}
              spellCheck={false} autoCapitalize="off" autoCorrect="off"
              className="min-w-0 flex-1 bg-transparent px-1 font-mono text-xs outline-none"
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Escape") {
                  event.preventDefault();
                  focusPanel();
                  setDraft(null);
                }
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <IconButton type="submit" label={t("files.goToPath")} className="size-6"
              disabled={!draft.trim()} onPointerDown={(event) => event.preventDefault()}>
              <ArrowRight />
            </IconButton>
          </>
        ) : (
          <>
            <nav ref={breadcrumb} aria-label={t("files.path")} className="min-w-0 overflow-x-auto [scrollbar-width:none]">
              <ol className="flex w-max items-center">
                {crumbs.map((crumb, index) => (
                  <li key={crumb.path} className="flex items-center">
                    {index > 0 && <ChevronRight aria-hidden="true" className="text-muted-foreground size-3" />}
                    <Button type="button" variant="ghost" size="xs" title={crumb.path}
                      aria-current={index === crumbs.length - 1 ? "location" : undefined}
                      className={cn("text-muted-foreground aria-[current=location]:text-foreground max-w-36 px-1 font-mono focus-visible:ring-inset",
                        // An elevated panel's root segment is tinted: every path here is root's.
                        elevated && index === 0 && "bg-warning/15 text-warning aria-[current=location]:text-warning")}
                      onClick={() => navigate(() => store.getState().navigate(crumb.path))}
                    >
                      <span className="truncate">{crumb.name}</span>
                    </Button>
                  </li>
                ))}
              </ol>
            </nav>
            <IconButton type="button" label={t("files.editPath")} className="h-6 min-w-6 flex-1 cursor-text justify-end px-1"
              disabled={path === null} onClick={() => setDraft(path)}>
              <Pencil className="size-3" />
            </IconButton>
          </>
        )}
      </div>
      {bookmarkHostId !== undefined && path !== null && (
        <RecentDirectories hostId={bookmarkHostId} path={path}
          onNavigate={(target) => navigate(() => store.getState().navigate(target, "user"))} />
      )}
      {bookmarkHostId !== undefined && path !== null && (
        <FileBookmarks hostId={bookmarkHostId} path={path}
          onNavigate={(target) => navigate(() => store.getState().navigate(target, "user"))} />
      )}
      <PreviewToggle store={store} />
      {onToggleSearch && (
        <IconButton type="button" label={t("files.search.open")} className="size-6"
          aria-pressed={searchOpen} disabled={path === null} onClick={onToggleSearch}>
          <Search />
        </IconButton>
      )}
      <IconButton
        type="button"
        label={t("files.newFile")}
        disabled={path === null}
        onClick={() => onOperation({ kind: "newFile" })}
      >
        <FilePlus />
      </IconButton>
      <IconButton
        type="button"
        label={t("files.newFolder")}
        disabled={path === null}
        onClick={() => onOperation({ kind: "newFolder" })}
      >
        <FolderPlus />
      </IconButton>
      <IconButton
        type="button"
        label={t("files.copyPath")}
        disabled={path === null}
        onClick={() => path !== null && void copyTextWithToast(path).catch(() => undefined)}
      >
        <Copy />
      </IconButton>
    </form>
  );
}

/** Shows or hides the preview beside the list; absent where files cannot be read. */
function PreviewToggle({ store }: { store: FileBrowserStore }) {
  const { t } = useTranslation();
  const shortcuts = useResolvedShortcuts();
  const canPreview = useStore(store, (s) => s.canPreview);
  const previewOpen = useStore(store, (s) => s.previewOpen);
  if (!canPreview) return null;
  return (
    <IconButton type="button" label={t("files.preview.toggle")} className="size-6"
      shortcut={shortcutLabel("filePreview", shortcuts)} aria-keyshortcuts={shortcutAriaLabel("filePreview", shortcuts)}
      aria-pressed={previewOpen} onClick={() => store.getState().togglePreview()}>
      <ScanEye />
    </IconButton>
  );
}

function FileTable({
  store,
  path,
  onOperation,
  onDownload,
  exchange,
  enableMove,
  onPaste,
  remoteClipboard,
  capabilities,
  terminal,
  comparePlace,
  dragOutHost,
}: {
  store: FileBrowserStore;
  path: string;
  onOperation(operation: FileOperation): void;
  onDownload?(names: string[]): void;
  exchange?: FileExchange;
  enableMove: boolean;
  onPaste?: () => void;
  remoteClipboard?: RemoteClipboard;
  capabilities: FsCapabilities;
  terminal?: FileTerminal;
  comparePlace?: ComparePlace;
  dragOutHost?: TransferHost;
}) {
  const { t, i18n } = useTranslation();
  const shortcuts = useResolvedShortcuts();
  const canRead = useStore(store, (s) => s.canPreview);
  const marked = useStore(fileCompare, (s) => s.marked);
  const entries = useStore(store, (s) => s.entries);
  const selection = useStore(store, (s) => s.selection);
  const loading = useStore(store, (s) => s.loading);
  const cut = useStore(store, (s) => s.cut);
  const moving = useStore(store, (s) => s.moving);
  const copying = useStore(store, (s) => s.copying);
  const folderSizes = useStore(store, (s) => s.folderSizes);
  const archiveTools = useStore(store, (s) => s.archiveTools);
  const revealed = useStore(store, (s) =>
    s.revealedName !== null && s.selection.has(s.revealedName) ? s.revealedName : null);
  const canStartMove = enableMove && !moving;
  const [prefs, setPrefs] = useSetting(filesSetting);
  const filter = useStore(store, (s) => s.filter);
  const columns: SortKey[] = ["name", "size"];
  if (prefs.showModified) columns.push("modified");
  if (prefs.showPermissions) columns.push("permissions");
  const sort = columns.includes(prefs.sort.key) ? prefs.sort : filesSetting.defaults.sort;
  const minWidth = columns.reduce((total, key) => total + columnWidths[key], 1.5);
  const gridTemplate = columns.map((key) => key === "name"
    ? `minmax(${columnWidths.name}rem, 1fr)`
    : `${columnWidths[key]}rem`).join(" ");
  /** Every entry the sort and hidden-file settings show; the typed filter narrows these to `rows`. */
  const shown = useMemo(
    () => shownEntries(entries, sort, prefs.showHidden, revealed),
    [entries, sort, prefs.showHidden, revealed],
  );
  const rows = useMemo(() => matchingEntries(shown, filter.trim()), [shown, filter]);
  const order = useMemo(() => rows.map((r) => r.name), [rows]);
  const dateFormat = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { dateStyle: "short", timeStyle: "short" }),
    [i18n.language],
  );

  const grid = useRef<HTMLDivElement>(null);
  const header = useRef<HTMLDivElement>(null);
  const { scroller, start, end, viewport, onScroll, resetScroll, scrollToRow } = useVirtualRows({
    count: rows.length,
    rowHeight,
    overscan,
    headerRef: header,
  });
  const [focused, setFocused] = useState<string | null>(null);
  const [rename, setRename] = useState<{
    name: string;
    value: string;
    busy: boolean;
    failure: CommandError | null;
  } | null>(null);
  const orderIndex = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < order.length; i++) map.set(order[i]!, i);
    return map;
  }, [order]);
  const focusName = focused ?? revealed;
  const focusIndex = focusName === null ? -1 : (orderIndex.get(focusName) ?? -1);
  const revealedIndex = revealed === null ? -1 : (orderIndex.get(revealed) ?? -1);
  useLayoutEffect(() => {
    if (revealedIndex < 0) return;
    scrollToRow(revealedIndex, "top");
    grid.current?.focus({ preventScroll: true });
  }, [revealedIndex, revealed, scrollToRow]);
  const baseId = useId();
  const rowId = (index: number) => `${baseId}-row-${index}`;
  const renameErrorId = `${baseId}-rename-error`;
  const entryNames = useMemo(() => entries.map((entry) => entry.name), [entries]);
  const renameProblem = rename && nameProblem(rename.value, entryNames, rename.name);
  const renameError = rename?.failure
    ? operationErrorText(t, rename.failure)
    : rename && renameProblem && renameProblem !== "empty"
      ? t(`files.nameProblem.${renameProblem}`, { name: rename.value })
      : null;

  // Keep the focused input mounted when scrolling moves its row outside the virtual window.
  const renameIndex = rename ? (orderIndex.get(rename.name) ?? -1) : -1;
  const visibleIndexes = Array.from({ length: end - start }, (_, offset) => start + offset);
  if (renameIndex >= 0 && renameIndex < start) visibleIndexes.unshift(renameIndex);
  if (renameIndex >= end) visibleIndexes.push(renameIndex);

  const select = (name: string, mode: SelectMode) => {
    setFocused(name);
    store.getState().select(name, mode, order);
  };
  const reveal = (index: number) => scrollToRow(index, "nearest");
  const beginRename = (name: string, index: number) => {
    if (rename?.busy || !capabilities.rename) return;
    setFocused(name);
    setRename({ name, value: name, busy: false, failure: null });
    reveal(index);
  };
  const onRenameKeyDown = async (event: KeyboardEvent<HTMLInputElement>) => {
    if (!rename || event.nativeEvent.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
    event.preventDefault();
    event.stopPropagation();
    if (rename.busy) return;
    const input = event.currentTarget;
    const close = (name: string) => {
      if (document.activeElement === input || (!input.isConnected && document.activeElement === document.body)) {
        grid.current?.focus({ preventScroll: true });
      }
      setFocused(name);
      setRename(null);
    };
    if (event.key === "Escape") {
      close(rename.name);
      return;
    }
    if (renameProblem) return;
    if (rename.name === rename.value) {
      close(rename.name);
      return;
    }
    setRename({ ...rename, busy: true, failure: null });
    const failure = await store.getState().rename(rename.name, rename.value);
    if (failure) setRename({ ...rename, busy: false, failure });
    else close(rename.value);
  };

  const sortBy = (key: SortKey) => {
    const direction = sort.key === key && sort.direction === "asc" ? "desc" : "asc";
    setPrefs({ ...prefs, sort: { key, direction } });
  };

  /**
   * The selection in display order, for row actions and the footer: what the hidden-file
   * setting shows, whether or not the typed filter matches it.
   */
  const selected = useMemo(() => shown.filter(({ name }) => selection.has(name)).map(({ name }) => name), [shown, selection]);
  const hiddenSelected = selection.size - selected.length;
  const filteredSelected = useMemo(() => {
    let count = 0;
    for (let i = 0; i < selected.length; i++) {
      if (!orderIndex.has(selected[i]!)) count++;
    }
    return count;
  }, [selected, orderIndex]);
  const selectedCopyPaths = useMemo(
    () => (exchange?.copy ? selected.map((name) => childPath(path, name)) : undefined),
    [exchange?.copy, selected, path],
  );
  const shownByName = useMemo(() => {
    const map = new Map<string, FileEntry>();
    for (let i = 0; i < shown.length; i++) map.set(shown[i]!.name, shown[i]!);
    return map;
  }, [shown]);
  const cutNames = useMemo(() => new Set(cut?.directory === path ? cut.names : []), [cut, path]);
  /** The selection's paths, typed into the Terminal: the selection, not what the filter shows. */
  const insertPaths = terminal && ((names: string[]) => {
    if (names.length > 0) terminal.insertPaths(names.map((name) => childPath(path, name)));
  });
  /** Comparing text files: two selected ones, or one with the file selected for compare before. */
  const compareActions = (entry: FileEntry, names: string[]): FileCompareActions | undefined => {
    if (!comparePlace || !canRead || !isFileLike(entry)) return undefined;
    const compareFile = (file: FileEntry): CompareFile => {
      const filePath = childPath(path, file.name);
      return {
        place: comparePlace,
        path: filePath,
        name: file.name,
        size: file.kind === "file" && !file.sizeUnknown ? file.size : null,
        source: store,
        read: () => store.getState().read(filePath),
      };
    };
    if (names.length === 2) {
      const pair = names.map((name) => shownByName.get(name));
      if (!pair.every((file) => file && isFileLike(file))) return undefined;
      return { pair: () => fileCompare.getState().compare(compareFile(pair[0]!), compareFile(pair[1]!)) };
    }
    if (names.length !== 1) return undefined;
    const file = compareFile(entry);
    return {
      mark: () => fileCompare.getState().mark(file),
      withMarked: marked && !sameFile(marked, file)
        ? { name: marked.name, run: () => fileCompare.getState().compare(marked, file) }
        : undefined,
    };
  };
  const askDelete = () => {
    const names = selected;
    if (names.length > 0) onOperation({ kind: "delete", names });
  };

  const cutEntries = (names: string[]) => {
    remoteClipboard?.onCut();
    store.getState().cutEntries(names);
  };
  const copyEntries = remoteClipboard && ((names: string[]) => {
    store.getState().clearCut();
    remoteClipboard.copy(names.map((name) => childPath(path, name)));
    showToast((t) => t("toast.filesCopied"));
  });

  const changeFilter = (next: string) => {
    store.getState().setFilter(next);
    resetScroll();
  };
  /** Printable text with no command modifier (AltGr characters count as text). */
  const typedText = (event: KeyboardEvent) =>
    [...event.key].length === 1 && !event.metaKey &&
    (!(event.ctrlKey || event.altKey) || event.getModifierState("AltGraph"));

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.target !== event.currentTarget || event.nativeEvent.isComposing) return;
    if (typedText(event) && (filter !== "" || event.key !== " ")) {
      event.preventDefault();
      changeFilter(filter + event.key);
      return;
    }
    if (filter !== "" && (event.key === "Escape" || (event.key === "Backspace" && !event.metaKey))) {
      event.preventDefault();
      event.stopPropagation();
      changeFilter(event.key === "Escape" ? "" : [...filter].slice(0, -1).join(""));
      return;
    }
    if (insertPaths && matchFileTerminalShortcut(event, getResolvedShortcuts()) === "fileInsertPath") {
      event.preventDefault();
      if (!event.repeat) insertPaths(selected);
      return;
    }
    const shortcut = matchFileClipboardShortcut(event, getResolvedShortcuts());
    if (selected.length > 0) {
      if (canStartMove && shortcut === "fileCut") {
        event.preventDefault();
        cutEntries(selected);
        return;
      }
      if (copyEntries && shortcut === "fileCopy") {
        event.preventDefault();
        if (!event.repeat) copyEntries(selected);
        return;
      }
    }
    const move = (to: number) => {
      const index = Math.max(0, Math.min(rows.length - 1, to));
      const row = rows[index];
      if (!row) return;
      event.preventDefault();
      select(row.name, event.shiftKey ? "range" : "only");
      reveal(index);
    };
    const page = Math.max(1, Math.floor(viewport / rowHeight) - 1);
    switch (event.key) {
      case "ArrowDown":
        return move(focusIndex + 1);
      case "ArrowUp":
        return move(focusIndex < 0 ? 0 : focusIndex - 1);
      case "PageDown":
        return move(focusIndex + page);
      case "PageUp":
        return move(focusIndex - page);
      case "Home":
        return move(0);
      case "End":
        return move(rows.length - 1);
      case "Enter": {
        const row = rows[focusIndex];
        if (row) {
          event.preventDefault();
          void store.getState().open(row);
        }
        return;
      }
      case "F2": {
        const row = rows[focusIndex];
        if (row) {
          event.preventDefault();
          beginRename(row.name, focusIndex);
        }
        return;
      }
      case "Delete":
        event.preventDefault();
        askDelete();
        return;
      case "Backspace":
        event.preventDefault();
        // Cmd+Backspace deletes, as in Finder; plain Backspace goes up.
        if (event.metaKey) askDelete();
        else void store.getState().up();
        return;
    }
  };

  return (
    <>
      {(exchange || filter !== "") && (
        <div className="relative mx-2 mb-2">
          <Search className="text-muted-foreground pointer-events-none absolute top-2 left-2 size-3.5" aria-hidden />
          <Input type="search" aria-label={t("sftp.filter")} placeholder={t("files.filterHint")}
            value={filter} className="h-7 pl-7 text-xs"
            onChange={(event) => {
              changeFilter(event.target.value);
              // The field goes away with the filter in a File panel; the list keeps the focus.
              if (!exchange && event.target.value === "") grid.current?.focus({ preventScroll: true });
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Escape" || event.key === "ArrowDown" || event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                if (event.key === "Escape") changeFilter("");
                grid.current?.focus({ preventScroll: true });
              }
            }} />
        </div>
      )}
      <ContextMenu>
        <ContextMenuTrigger asChild disabled={!onPaste && !terminal}>
          <div
            ref={grid}
            role="grid"
            aria-label={t("files.listLabel", { path })}
            aria-rowcount={rows.length + 1}
            aria-multiselectable
            aria-busy={loading || moving || copying}
            aria-activedescendant={focusIndex >= 0 ? rowId(focusIndex) : undefined}
            tabIndex={0}
            onKeyDown={onKeyDown}
            className="focus-visible:ring-ring/50 isolate flex min-h-0 flex-1 flex-col text-[12.5px] outline-none focus-visible:ring-[3px] focus-visible:ring-inset"
          >
            <div
              ref={scroller}
              className="min-h-0 flex-1 overflow-auto"
              onScroll={onScroll}
            >
              <div style={{ minWidth: `${minWidth}rem`, "--file-columns": gridTemplate } as CSSProperties}>
                <div ref={header} role="row" aria-rowindex={1}
                  className={cn(columnGrid, "bg-surface sticky top-0 z-10 h-6.5 items-center border-b border-[var(--border-subtle)] px-3 pb-1")}
                >
                  {columns.map((key) => (
                    <HeaderCell key={key} label={t(`files.columns.${key}`)} sortKey={key}
                      sort={sort} onSort={sortBy} end={key === "size"} />
                  ))}
                </div>
                <div className={cn("px-2 pb-2", loading && "opacity-70")}>
                  {rows.length === 0 ? (
                    <p className="text-muted-foreground p-6 text-center">{filter.trim() ? t("sftp.noMatches") : t("files.emptyFolder")}</p>
                  ) : (
                    <div role="rowgroup" className="relative" style={{ height: rows.length * rowHeight }}>
                      {visibleIndexes.map((index) => {
                        const entry = rows[index]!;
                        const isSelected = selection.has(entry.name);
                        const names = isSelected ? selected : [entry.name];
                        const paths = exchange?.copy ? (isSelected ? selectedCopyPaths : [childPath(path, entry.name)]) : undefined;
                        return (
                          <FileRow
                            key={entry.name}
                            id={rowId(index)}
                            index={index}
                            entry={entry}
                            shortcuts={shortcuts}
                            path={path}
                            exchange={exchange}
                            dragPaths={paths}
                            filePromise={() => store.getState().filePromise(path, names)}
                            dragOut={dragOutHost && (() => ({ host: dragOutHost, paths: names.map((name) => childPath(path, name)) }))}
                            paneId={remoteClipboard?.paneId}
                            move={canStartMove ? { directory: path, names } : undefined}
                            cut={cutNames.has(entry.name)}
                            onCut={canStartMove ? () => cutEntries(names) : undefined}
                            onClipboardCopy={copyEntries && (() => copyEntries(names))}
                            onPaste={onPaste}
                            onCopy={paths && (() => exchange?.copy?.(paths))}
                            onInsertPath={insertPaths && (() => insertPaths(names))}
                            onTerminalCd={terminal && isDirLike(entry) ? () => terminal.cd(childPath(path, entry.name)) : undefined}
                            compare={compareActions(entry, names)}
                            selected={selection.has(entry.name)}
                            focused={index === focusIndex}
                            nameEditor={rename?.name === entry.name ? (
                              <Input
                                aria-label={t("files.rename.title", { name: entry.name })}
                                aria-describedby={renameError ? renameErrorId : undefined}
                                aria-invalid={!!renameError || undefined}
                                className="bg-surface h-5 rounded-sm px-1 py-0 text-[12.5px] md:text-[12.5px]"
                                autoFocus
                                autoCapitalize="off"
                                autoCorrect="off"
                                spellCheck={false}
                                readOnly={rename.busy}
                                value={rename.value}
                                onFocus={(event) => {
                                  const dot = entry.name.lastIndexOf(".");
                                  event.target.setSelectionRange(0, dot > 0 ? dot : entry.name.length);
                                }}
                                onChange={(event) => setRename({ ...rename, value: event.target.value, failure: null })}
                                onKeyDown={onRenameKeyDown}
                                onClick={(event) => event.stopPropagation()}
                                onDoubleClick={(event) => event.stopPropagation()}
                                onContextMenu={(event) => event.stopPropagation()}
                              />
                            ) : undefined}
                            modified={prefs.showModified ? (entry.modified === null ? "" : dateFormat.format(entry.modified * 1000)) : undefined}
                            showPermissions={prefs.showPermissions}
                            onClick={(event) => select(entry.name, clickMode(event))}
                            onOpen={() => void store.getState().open(entry)}
                            onOpenWith={exchange?.side !== "local" && isFileLike(entry)
                              ? (application) => void store.getState().openWith(entry, application) : undefined}
                            onContextMenu={() => {
                              if (!selection.has(entry.name)) select(entry.name, "only");
                            }}
                            capabilities={capabilities}
                            archiveTools={archiveTools}
                            canExtract={names.length === 1 && isFileLike(entry) && extractTarget(entry.name) !== null}
                            onOperation={(kind) => {
                              if (kind === "rename") beginRename(entry.name, index);
                              else if (kind === "permissions" || kind === "properties") onOperation({ kind, entry, directory: path });
                              else if (kind === "newFolder" || kind === "newFile") onOperation({ kind });
                              else if (kind === "compress") onOperation({ kind, directory: path, names });
                              else if (kind === "extract") onOperation({ kind, directory: path, archive: entry.name });
                              else if (kind === "symlink") {
                                onOperation({ kind, target: childPath(path, entry.name), name: `${entry.name}-link` });
                              }
                              else onOperation({ kind, names });
                            }}
                            onDownload={onDownload && (() => onDownload(names))}
                            folderSize={entry.kind === "dir" && exchange?.side !== "local" ? {
                              current: folderSizes.get(entry.name),
                              calculate: () => void store.getState().calculateFolderSize(entry.name),
                              cancel: () => {
                                grid.current?.focus({ preventScroll: true });
                                store.getState().cancelFolderSize(entry.name);
                              },
                            } : undefined}
                          />
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </ContextMenuTrigger>
        {(onPaste || terminal) && (
          <ContextMenuContent>
            {onPaste && <PasteItem onPaste={onPaste} />}
            {terminal && (
              <ContextMenuItem onSelect={() => terminal.cd(path)}>
                <SquareTerminal />
                {t("files.terminal.cd")}
                <ContextMenuShortcut>{shortcutLabel("fileTerminalCd", shortcuts)}</ContextMenuShortcut>
              </ContextMenuItem>
            )}
          </ContextMenuContent>
        )}
      </ContextMenu>
      {renameError && (
        <p id={renameErrorId} role="alert" className="text-destructive shrink-0 px-3 pb-1 text-xs">
          {renameError}
        </p>
      )}
      <div role="status" className="text-muted-foreground flex shrink-0 flex-wrap gap-x-3 gap-y-0.5 border-t px-3 py-1 text-xs tabular-nums">
        <span>{t("files.entryCount", { count: rows.length })}</span>
        <span>{t("files.selectedCount", { count: selected.length })}</span>
        {filteredSelected > 0 && <span>{t("files.filteredSelectedCount", { count: filteredSelected })}</span>}
        {hiddenSelected > 0 && <span>{t("files.hiddenSelectedCount", { count: hiddenSelected })}</span>}
        {moving && <span>{t("files.move.moving")}</span>}
        {copying && <span>{t("files.copyOnHost.copying")}</span>}
      </div>
    </>
  );
}

function clickMode(event: MouseEvent): SelectMode {
  if (event.shiftKey) return "range";
  if (event.metaKey || event.ctrlKey) return "toggle";
  return "only";
}

function HeaderCell({
  label,
  sortKey,
  sort,
  onSort,
  end = false,
}: {
  label: string;
  sortKey: SortKey;
  sort: { key: SortKey; direction: "asc" | "desc" };
  onSort(key: SortKey): void;
  end?: boolean;
}) {
  const active = sort.key === sortKey;
  const Arrow = sort.direction === "asc" ? ChevronUp : ChevronDown;
  return (
    <div
      role="columnheader"
      aria-sort={active ? (sort.direction === "asc" ? "ascending" : "descending") : "none"}
      className={cn("flex min-w-0", end && "justify-end")}
    >
      <button
        type="button"
        className={cn(
          "text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 flex min-w-0 items-center gap-0.5 rounded-sm px-1 text-xs font-medium outline-none focus-visible:ring-[3px]",
          active && "text-foreground",
        )}
        onClick={() => onSort(sortKey)}
      >
        <span className="truncate">{label}</span>
        {active && <Arrow className="size-3 shrink-0" aria-hidden />}
      </button>
    </div>
  );
}

/** A row's comparison entries: the two selected files, or the file selected for compare and this one. */
interface FileCompareActions {
  pair?: () => void;
  mark?: () => void;
  withMarked?: { name: string; run(): void };
}

function FileRow({
  id,
  index,
  entry,
  shortcuts,
  path,
  selected,
  focused,
  nameEditor,
  modified,
  showPermissions,
  onClick,
  onOpen,
  onOpenWith,
  onContextMenu,
  onOperation,
  capabilities,
  archiveTools,
  canExtract,
  onDownload,
  exchange,
  dragPaths,
  filePromise,
  dragOut,
  onCopy,
  paneId,
  move,
  cut,
  onClipboardCopy,
  onCut,
  onPaste,
  onInsertPath,
  onTerminalCd,
  folderSize,
  compare,
}: {
  id: string;
  index: number;
  entry: FileEntry;
  shortcuts: ResolvedShortcuts;
  path: string;
  selected: boolean;
  focused: boolean;
  nameEditor?: ReactNode;
  modified?: string;
  showPermissions: boolean;
  onClick(event: MouseEvent): void;
  onOpen(): void;
  /** Remote files: opens it in a chosen application ("Open with"). */
  onOpenWith?: (application: string | null) => void;
  onContextMenu(): void;
  onOperation(kind: FileOperation["kind"] | "rename"): void;
  capabilities: FsCapabilities;
  /** The Host's archive programs; `null` while unknown. */
  archiveTools: ArchiveTools | null;
  canExtract: boolean;
  onDownload?: () => void;
  exchange?: FileExchange;
  dragPaths?: string[];
  filePromise(): FilePromise | null;
  dragOut?: () => DragOutSource;
  onCopy?: () => void;
  paneId?: string;
  move?: FileMove;
  cut: boolean;
  onClipboardCopy?: () => void;
  onCut?: () => void;
  onPaste?: () => void;
  onInsertPath?: () => void;
  onTerminalCd?: () => void;
  folderSize?: { current?: FolderSize; calculate(): void; cancel(): void };
  compare?: FileCompareActions;
}) {
  const { t } = useTranslation();
  const renameOnMenuClose = useRef(false);
  const dir = isDirLike(entry);
  const { setNodeRef: setDragRef, listeners, isDragging } = useDraggable({
    id, disabled: (!dragPaths && !move) || !!nameEditor,
    data: { side: exchange?.side, paths: dragPaths, move, paneId, filePromise, dragOut },
  });
  const { setNodeRef: setDropRef, isOver } = useDroppable({
    id, disabled: !move || !dir || !!nameEditor, data: { folder: entry.name, directory: path, paneId } satisfies FilePanelDropTarget,
  });
  const setNodeRef = useCallback((node: HTMLElement | null) => {
    setDragRef(node);
    setDropRef(node);
  }, [setDragRef, setDropRef]);
  const { Icon, color } = entryIcons[fileIconKind(entry)];
  const size = folderSize?.current;
  const sizeError = size?.state === "failed" ? operationErrorText(t, size.error) : undefined;
  const cancelSize = t("files.folderSize.cancel", { name: entry.name });
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          ref={setNodeRef}
          {...listeners}
          id={id}
          role="row"
          aria-rowindex={index + 2}
          aria-selected={selected}
          className={cn(
            columnGrid,
            "absolute inset-x-0 items-center rounded-sm px-1 select-none",
            selected ? "bg-selected" : "hover:bg-accent/60",
            (isDragging || cut) && "opacity-50",
            isOver && "bg-selected ring-ring ring-2 ring-inset",
            focused && "ring-ring/40 ring-1 ring-inset",
          )}
          style={{ top: index * rowHeight, height: rowHeight }}
          onClick={onClick}
          onDoubleClick={onOpen}
          onContextMenu={onContextMenu}
        >
          <div role="gridcell" className="flex min-w-0 items-center gap-1.5 px-1">
            <Icon
              className={cn("size-3.5 shrink-0", color)}
              aria-hidden
            />
            {nameEditor ?? <span className="truncate">{entry.name}</span>}
          </div>
          <div role="gridcell" className="text-muted-foreground truncate px-1 text-right tabular-nums">
            {entry.kind === "file" && formatSize(entry.size)}
            {size?.state === "complete" && formatSize(size.bytes)}
            {size?.state === "calculating" && (
              <span className="inline-flex items-center gap-1">
                <span role="status" className="sr-only">{t("files.folderSize.calculating", { name: entry.name })}</span>
                <LoaderCircle className="size-3 motion-safe:animate-spin" aria-hidden />
                <IconButton
                  label={cancelSize}
                  className="size-5 [&_svg]:size-3"
                  onPointerDown={(event) => event.stopPropagation()}
                  onDoubleClick={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    folderSize?.cancel();
                  }}
                >
                  <X />
                </IconButton>
              </span>
            )}
            {sizeError && (
              <span className="text-destructive inline-flex" title={sizeError}>
                <span role="alert" className="sr-only">{sizeError}</span>
                <CircleAlert className="size-3.5" aria-hidden />
              </span>
            )}
          </div>
          {modified !== undefined && (
            <div role="gridcell" title={modified} className="text-muted-foreground truncate px-1 tabular-nums">
              {modified}
            </div>
          )}
          {showPermissions && (
            <div role="gridcell" className="text-muted-foreground truncate px-1 font-mono text-xs">
              {formatPermissions(entry)}
            </div>
          )}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent
        className="min-w-40"
        onCloseAutoFocus={(event) => {
          if (!renameOnMenuClose.current) return;
          renameOnMenuClose.current = false;
          event.preventDefault();
          onOperation("rename");
        }}
      >
        {dir && <ContextMenuItem onSelect={onOpen}>{t("files.open")}</ContextMenuItem>}
        {folderSize && (size?.state === "calculating" ? (
          <ContextMenuItem onSelect={folderSize.cancel}><X />{cancelSize}</ContextMenuItem>
        ) : (
          <ContextMenuItem onSelect={folderSize.calculate}>
            <Calculator />{t("files.folderSize.calculate")}
          </ContextMenuItem>
        ))}
        {isFileLike(entry) && (
          <ContextMenuItem onSelect={onOpen}>
            <FilePen />
            {t(exchange?.side === "local" ? "files.open" : "files.openInEditor")}
          </ContextMenuItem>
        )}
        {onOpenWith && <OpenWithMenu name={entry.name} onOpen={onOpenWith} />}
        {onCopy && (
          <ContextMenuItem onSelect={onCopy}>
            {exchange?.side === "local" ? <Upload /> : <Download />}
            {t(exchange?.side === "local" ? "sftp.uploadSelection" : "sftp.downloadSelection")}
          </ContextMenuItem>
        )}
        {onDownload && (
          <ContextMenuItem onSelect={onDownload}>
            <Download />
            {t("files.download")}
          </ContextMenuItem>
        )}
        {compare?.pair && (
          <ContextMenuItem onSelect={compare.pair}>
            <FileDiff />
            {t("files.compare.selected")}
          </ContextMenuItem>
        )}
        {compare?.withMarked && (
          <ContextMenuItem onSelect={compare.withMarked.run}>
            <FileDiff />
            {t("files.compare.withMarked", { name: compare.withMarked.name })}
          </ContextMenuItem>
        )}
        {compare?.mark && (
          <ContextMenuItem onSelect={compare.mark}>
            <FileDiff />
            {t("files.compare.mark")}
          </ContextMenuItem>
        )}
        <ContextMenuItem onSelect={() => void copyTextWithToast(childPath(path, entry.name)).catch(() => undefined)}>
          <Copy />
          {t("files.copyPath")}
        </ContextMenuItem>
        {onInsertPath && (
          <ContextMenuItem onSelect={onInsertPath}>
            <TextCursorInput />
            {t("files.terminal.insertPath")}
            <ContextMenuShortcut>{shortcutLabel("fileInsertPath", shortcuts)}</ContextMenuShortcut>
          </ContextMenuItem>
        )}
        {onTerminalCd && (
          <ContextMenuItem onSelect={onTerminalCd}>
            <SquareTerminal />
            {t("files.terminal.cdFolder")}
          </ContextMenuItem>
        )}
        {onClipboardCopy && (
          <ContextMenuItem onSelect={onClipboardCopy}>
            <Copy />
            {t("files.copy")}
            <ContextMenuShortcut>{shortcutLabel("fileCopy", shortcuts)}</ContextMenuShortcut>
          </ContextMenuItem>
        )}
        {onCut && (
          <ContextMenuItem onSelect={onCut}>
            <Scissors />
            {t("files.move.cut")}
            <ContextMenuShortcut>{shortcutLabel("fileCut", shortcuts)}</ContextMenuShortcut>
          </ContextMenuItem>
        )}
        {onPaste && <PasteItem onPaste={onPaste} />}
        <ContextMenuSeparator />
        {exchange?.side !== "local" && capabilities.archive && (
          <>
            <ArchiveMenuItem
              icon={<FileArchive />}
              label={t("files.archive.compressAction")}
              // Unavailable only when no format can be made; the dialog names what each one lacks.
              missing={compressFormats.every((format) => missingTool(compressTools(format), archiveTools) !== null)
                ? missingTool(compressTools(compressFormats[0]), archiveTools) : null}
              onSelect={() => onOperation("compress")}
            />
            {canExtract && (
              <ArchiveMenuItem
                icon={<FolderOpen />}
                label={t("files.archive.extractAction")}
                missing={missingTool(extractTarget(entry.name)?.tools ?? [], archiveTools)}
                onSelect={() => onOperation("extract")}
              />
            )}
          </>
        )}
        {capabilities.rename && (
          <ContextMenuItem onSelect={() => { renameOnMenuClose.current = true; }}>
            <Pencil />
            {t("files.renameAction")}
          </ContextMenuItem>
        )}
        {capabilities.permissions && entry.kind !== "symlink" && !(exchange?.side === "local" && entry.permissions === null) && (
          <ContextMenuItem onSelect={() => onOperation("permissions")}>
            <KeyRound />
            {t("files.permissionsAction")}
          </ContextMenuItem>
        )}
        {capabilities.symlink && (
          <ContextMenuItem onSelect={() => onOperation("symlink")}>
            <Link2 />
            {t("files.symlink.action")}
          </ContextMenuItem>
        )}
        {exchange?.side !== "local" && (
          <ContextMenuItem onSelect={() => onOperation("properties")}>
            <Info />
            {t("files.propertiesAction")}
          </ContextMenuItem>
        )}
        <ContextMenuItem onSelect={() => onOperation("newFile")}>
          <FilePlus />
          {t("files.newFileAction")}
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => onOperation("newFolder")}>
          <FolderPlus />
          {t("files.newFolderAction")}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive" onSelect={() => onOperation("delete")}>
          <Trash2 />
          {t("files.deleteAction")}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function PasteItem({ onPaste }: { onPaste(): void }) {
  const { t } = useTranslation();
  const shortcuts = useResolvedShortcuts();
  return (
    <ContextMenuItem onSelect={onPaste}>
      <ClipboardPaste />
      {t("files.move.paste")}
      <ContextMenuShortcut>{shortcutLabel("filePaste", shortcuts)}</ContextMenuShortcut>
    </ContextMenuItem>
  );
}

/** The saved Host's recent directories, to go back to one; nothing in privacy mode. */
function RecentDirectories({ hostId, path, onNavigate }: { hostId: HostId; path: string; onNavigate(path: string): void }) {
  const { t } = useTranslation();
  const [history] = useSetting(recentDirectoriesSetting);
  const [privacyMode] = useSetting(privacyModeSetting);
  const afterMenuClose = useRef<string | null>(null);
  if (privacyMode) return null;
  const directories = recentDirectories(history, hostId);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton type="button" label={t("files.recentDirectories.menu")} className="size-6">
          <History />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-w-[min(24rem,90vw)]"
        onCloseAutoFocus={(event) => {
          const target = afterMenuClose.current;
          if (target === null) return;
          afterMenuClose.current = null;
          event.preventDefault();
          onNavigate(target);
        }}>
        {directories.length === 0 ? <DropdownMenuLabel>{t("files.recentDirectories.empty")}</DropdownMenuLabel>
          : directories.map((directory) => (
            <DropdownMenuItem key={directory} title={directory} className="font-mono text-xs"
              aria-current={directory === path ? "location" : undefined}
              onSelect={() => { afterMenuClose.current = directory; }}>
              <span className="truncate">{directory}</span>
            </DropdownMenuItem>
          ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** An archive operation in the row menu, disabled with the program the Host lacks for it. */
function ArchiveMenuItem({ icon, label, missing, onSelect }: {
  icon: ReactNode;
  label: string;
  missing: ArchiveTool | null;
  onSelect(): void;
}) {
  const { t } = useTranslation();
  return (
    <ContextMenuItem disabled={missing !== null} onSelect={onSelect}>
      {icon}
      {label}
      {missing !== null && (
        <span className="ml-auto pl-3 text-muted-foreground text-xs">{t("files.archive.needsTool", { tool: missing })}</span>
      )}
    </ContextMenuItem>
  );
}
