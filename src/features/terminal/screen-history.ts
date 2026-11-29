import { SerializeAddon } from "@xterm/addon-serialize";
import type { Terminal as XTerm } from "@xterm/xterm";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import { atParserBoundary, restoreTerminalScreen } from "@/features/workspace/tab-window-move";
import { workspaceSetting } from "@/features/workspace/workspace-prefs";
import { deleteScreenSnapshots, loadScreenSnapshot, saveScreenSnapshot, type ScreenSnapshot } from "@/lib/ipc/screens";
import type { DurableTerminalAttach, TerminalId, TerminalSize } from "@/lib/ipc/terminal";
import { getSetting } from "@/lib/storage";
import type { CommandMarkSnapshot } from "./command-marks";
import { RECONNECT_RESET } from "./reconnect-reset";
import type { TrackedShell } from "./shellIntegration";
import type { TerminalTriggers } from "./xterm-triggers";

/**
 * Screen history restore: every Terminal pane's screen is saved while its output pauses and shown
 * again after the app restarts, before the pane's new shell (or its Durable Terminal's output from
 * where the screen ends). Saved by the core (`terminal::ScreenSnapshots`), private to the user and
 * local to this computer; never while privacy mode is on.
 */

/** What is kept with a saved screen besides its text. Times are wall-clock milliseconds. */
export interface SavedScreenView {
  /** Rows the view was scrolled up from the bottom. */
  scrollOffset: number;
  marks?: CommandMarkSnapshot[];
  /** Shell integration state, for a Durable Terminal that goes on after the screen. */
  shell?: TrackedShell;
  cwd?: string;
}

export interface SavedScreen {
  size: TerminalSize;
  screen: string;
  durable?: Required<Omit<DurableTerminalAttach, "check">>;
  view: SavedScreenView;
}

/** Output must pause this long before the screen is saved. */
export const screenSaveIdleMs = 2000;
/** The longest serialized screen saved; longer ones keep less scrollback. */
export const maxSavedScreenLength = 4 * 1024 * 1024;

/** Whether screens may be saved now: screen history restore is on, tabs are restored and privacy mode is off. */
export function screenSavingEnabled(): boolean {
  const prefs = getSetting(workspaceSetting);
  return prefs.restoreScreens && prefs.restoreTabs !== "none" && !getSetting(privacyModeSetting);
}

/** Saves in flight by pane: deleting a pane's screen waits for them. */
const saving = new Map<string, Promise<unknown>>();
/** Panes this Window restored at startup, with their saved screen once asked for. */
const restored = new Map<string, Promise<SavedScreen | null> | undefined>();

export const savedScreens = {
  /** These panes come from the saved workspace: each may show the screen it had. */
  expect(paneIds: Iterable<string>): void {
    for (const id of paneIds) if (!restored.has(id)) restored.set(id, undefined);
  },
  /** Whether the pane may have a screen to show (`take`). */
  restoring(paneId: string): boolean {
    return restored.has(paneId);
  },
  /** The screen to show in a restored pane before its Terminal opens; `null` for any other pane. */
  take(paneId: string): Promise<SavedScreen | null> {
    if (!restored.has(paneId) || !screenSavingEnabled()) return Promise.resolve(null);
    let saved = restored.get(paneId);
    if (!saved) {
      saved = loadScreenSnapshot(paneId).then(readSnapshot, () => null);
      restored.set(paneId, saved);
    }
    return saved;
  },
  /** The pane's Terminal opened: from now on its own screen is what is saved. */
  done(paneId: string): void {
    restored.delete(paneId);
  },
  /** These panes closed: their saved screens are deleted, after any save still on its way. */
  async forget(paneIds: readonly string[]): Promise<void> {
    if (paneIds.length === 0) return;
    for (const id of paneIds) restored.delete(id);
    await Promise.allSettled(paneIds.map((id) => saving.get(id)));
    await deleteScreenSnapshots(paneIds);
  },
};

/** Repairs what the core hands back; a screen without its text is no screen. */
function readSnapshot(snapshot: ScreenSnapshot | null): SavedScreen | null {
  if (!snapshot || typeof snapshot.screen !== "string") return null;
  const { cols, rows } = snapshot.size ?? {};
  if (!positive(cols) || !positive(rows)) return null;
  const raw = (snapshot.view ?? {}) as Partial<Record<keyof SavedScreenView, unknown>>;
  const view: SavedScreenView = {
    scrollOffset: typeof raw.scrollOffset === "number" && raw.scrollOffset >= 0 ? Math.floor(raw.scrollOffset) : 0,
  };
  if (Array.isArray(raw.marks)) view.marks = raw.marks.map(markFromWallClock);
  if (raw.shell && typeof raw.shell === "object") view.shell = shellFromWallClock(raw.shell as TrackedShell);
  if (typeof raw.cwd === "string") view.cwd = raw.cwd;
  return { size: { cols, rows }, screen: snapshot.screen, durable: snapshot.durable, view };
}

const positive = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value > 0;

/** Mark and command times are `performance.now()` values, which start again in every run. */
const toWallClock = (time: number) => time + performance.timeOrigin;
const fromWallClock = (time: number) => time - performance.timeOrigin;

/** A file on disk vouches for no command line, so a saved mark keeps no trust (`CommandMark.trusted`). */
function markToWallClock(mark: CommandMarkSnapshot): CommandMarkSnapshot {
  const command = mark.command && { ...mark.command, startedAt: toWallClock(mark.command.startedAt) };
  delete command?.trusted;
  return {
    ...mark,
    ...(command && { command }),
    ...(mark.end && { end: { ...mark.end, endedAt: toWallClock(mark.end.endedAt) } }),
  };
}

function markFromWallClock(mark: CommandMarkSnapshot): CommandMarkSnapshot {
  return {
    ...mark,
    ...(mark.command && { command: { ...mark.command, startedAt: fromWallClock(mark.command.startedAt) } }),
    ...(mark.end && { end: { ...mark.end, endedAt: fromWallClock(mark.end.endedAt) } }),
  };
}

function shellToWallClock(shell: TrackedShell): TrackedShell {
  return { ...shell, command: shell.command && { ...shell.command, startedAt: toWallClock(shell.command.startedAt) } };
}

function shellFromWallClock(shell: TrackedShell): TrackedShell {
  const { command } = shell;
  return { ...shell, terminalId: undefined, command: command && { ...command, startedAt: fromWallClock(command.startedAt) } };
}

/** The screen and scrollback as escape sequences, cut to `maxSavedScreenLength` by keeping less scrollback. */
function serializeScreen(xterm: XTerm): string {
  const serializer = new SerializeAddon();
  serializer.activate(xterm);
  let scrollback = xterm.buffer.active.length;
  for (;;) {
    const screen = serializer.serialize({ scrollback });
    if (screen.length <= maxSavedScreenLength || scrollback === 0) return screen;
    scrollback = Math.floor(scrollback / 2);
  }
}

export interface ScreenSaveOptions {
  paneId: string;
  /** Whether this screen is the pane's to save now (its Terminal is open and not moving away). */
  canSave(): boolean;
  /** The Terminal the screen shows, and whether it is a Durable Terminal. */
  terminal(): { id: TerminalId | undefined; durable: boolean };
  /** The Terminal's output offset the screen has reached. */
  offset(): number;
  marks?(): CommandMarkSnapshot[];
  shell?(): TrackedShell | undefined;
  cwd?(): string | undefined;
  /** How long output must pause; `screenSaveIdleMs` by default. */
  idleMs?: number;
}

/** Saves `xterm`'s screen once its output or size has been still for `screenSaveIdleMs`. */
export function saveScreenWhenIdle(xterm: XTerm, options: ScreenSaveOptions): { dispose(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let last: string | undefined;
  const schedule = () => {
    if (disposed) return;
    clearTimeout(timer);
    timer = setTimeout(save, options.idleMs ?? screenSaveIdleMs);
  };
  const save = () => {
    timer = undefined;
    if (disposed || !screenSavingEnabled() || !options.canSave()) return;
    // Only whole characters and sequences serialize; try again once the rest has arrived.
    if (!atParserBoundary(xterm)) {
      schedule();
      return;
    }
    const buffer = xterm.buffer.active;
    const scrollOffset = buffer.baseY - buffer.viewportY;
    // Reading the marks unfolds folded commands, whose rows the screen must hold.
    const marks = options.marks?.().map(markToWallClock);
    const screen = serializeScreen(xterm);
    const { id, durable } = options.terminal();
    const offset = options.offset();
    const shell = options.shell?.();
    const view: SavedScreenView = {
      scrollOffset,
      ...(marks && { marks }),
      ...(shell && { shell: shellToWallClock(shell) }),
      ...(options.cwd?.() !== undefined && { cwd: options.cwd()! }),
    };
    const key = JSON.stringify([offset, xterm.cols, xterm.rows, screen, view]);
    if (key === last) return;
    const previous = saving.get(options.paneId) ?? Promise.resolve();
    const write = previous.then(() => saveScreenSnapshot(options.paneId, id, durable, {
      size: { cols: xterm.cols, rows: xterm.rows }, offset, screen, view,
    })).then((saved) => {
      if (saved) last = key;
    }, () => undefined);
    saving.set(options.paneId, write);
    void write.finally(() => {
      if (saving.get(options.paneId) === write) saving.delete(options.paneId);
    });
  };
  const subscriptions = [xterm.onWriteParsed(schedule), xterm.onResize(schedule)];
  return {
    dispose() {
      disposed = true;
      clearTimeout(timer);
      subscriptions.forEach((subscription) => subscription.dispose());
    },
  };
}

/**
 * Shows a saved screen: written at its saved size, then fitted to `xterm` (`onScreen` runs in
 * between, for Command marks). Triggers, notifications, bells and clipboard writes in it do
 * nothing. With `newShell`, a new shell follows: the old one's modes are reset and a line says
 * where the restored history ends.
 */
export async function restoreSavedScreen(xterm: XTerm, saved: SavedScreen, signal: AbortSignal, options: {
  triggers?: TerminalTriggers;
  onScreen?(): void;
  /** The line after a restored screen that a new shell follows. */
  newShell?: string;
}): Promise<void> {
  const write = (text: string) => new Promise<void>((resolve) => xterm.write(text, resolve));
  options.triggers?.suspend();
  try {
    await restoreTerminalScreen(xterm, {
      grid: saved.size, screen: saved.screen, scrollOffset: saved.view.scrollOffset,
    }, signal, options.onScreen);
    if (options.newShell !== undefined) {
      await write(RECONNECT_RESET);
      const lineStart = xterm.buffer.active.cursorX === 0 ? "" : "\r\n";
      await write(`${lineStart}\x1b[2m${options.newShell}\x1b[0m`);
    }
  } finally {
    // Triggers go on from the cursor's line, which holds nothing new.
    options.triggers?.resume();
  }
  if (options.newShell !== undefined && !signal.aborted) await write("\r\n");
}
