import { SerializeAddon } from "@xterm/addon-serialize";
import type { Terminal as XTerm } from "@xterm/xterm";
import { createStore } from "zustand/vanilla";
import type { CommandMarkSnapshot } from "@/features/terminal/command-marks";
import type { TrackedShell } from "@/features/terminal/shellIntegration";
import { terminalOutputs } from "@/features/terminal/terminal-outputs";
import { isTemporaryHost } from "@/lib/ipc/hosts";
import { drainTerminalWrites, type TerminalId, type TerminalSize } from "@/lib/ipc/terminal";
import { cancelTabMove, completeTabMove, openTabMove, prepareTabMove, readIncomingTabMove, type TabDrop } from "@/lib/ipc/windows";
import { movedTabLayout, tabPanes, type Tab } from "./tabs";

type TerminalState = {
  /** The Terminal's output offset the screen has reached. */
  offset: number;
  cwd?: string;
  local?: { shellProgram: string; wslDistribution: string | null; shellFallback: boolean };
  generation?: number;
  shell?: TrackedShell;
  marks?: CommandMarkSnapshot[];
};

interface MovedPane extends TerminalState {
  id: TerminalId;
  grid: TerminalSize;
  screen: string;
  scrollOffset: number;
  log: boolean;
  recording: boolean;
}

interface TabMove {
  tab: Tab;
  panes: Record<string, MovedPane>;
}

export const liveMoveTerminals = createStore<ReadonlyMap<string, {
  id: TerminalId; xterm: XTerm; state(): TerminalState;
}>>(() => new Map());

export function registerMovableTerminal(paneId: string, id: TerminalId, xterm: XTerm, state: () => TerminalState) {
  const entry = { id, xterm, state };
  liveMoveTerminals.setState((panes) => new Map(panes).set(paneId, entry), true);
  return () => {
    const panes = liveMoveTerminals.getState();
    if (panes.get(paneId) !== entry) return;
    const next = new Map(panes);
    next.delete(paneId);
    liveMoveTerminals.setState(next, true);
  };
}

export function canMoveToWindow(tab: Tab, live: ReadonlyMap<string, unknown>): boolean {
  return tabPanes(tab).every((pane) => {
    if (pane.kind === "local-terminal") return live.has(pane.id);
    if (pane.kind === "remote-terminal") {
      // A restored pane that has not started connecting has nothing running to move.
      return (pane.status === "connected" && live.has(pane.id))
        || pane.restoreConnection === "manual" || pane.restoreConnection === "whenShown";
    }
    return true;
  });
}

/** Terminal panes in this Window whose Terminal shows a tmux view, which cannot move yet. */
const tmuxViewPanes = new Set<string>();

export function markTmuxView(paneId: string, on: boolean) {
  if (on) tmuxViewPanes.add(paneId);
  else tmuxViewPanes.delete(paneId);
}

export function tmuxViewIn(tab: Tab): boolean {
  return tabPanes(tab).some((pane) => tmuxViewPanes.has(pane.id));
}

/** Why a tab dragged out of its Window stays: `null` when it moves. */
export type DragOutRefusal = "home" | "notTerminal" | "tmuxView" | "notReady" | "onlyTab";

/**
 * Whether a tab dropped outside its Window moves: to a new Window on the desktop (`newWindow`) or
 * into another open Window (`window`). Only Terminal tabs move (Home is each Window's own; the
 * other pages open again in any Window). A locked tab moves and stays locked. A Window's only tab
 * moves only into another Window: on the desktop it would just be the same Window again.
 */
export function dragOutRefusal(tab: Tab, { live, tmuxView, destination, onlyTab }: {
  live: ReadonlyMap<string, unknown>;
  tmuxView: ReadonlySet<string>;
  destination: "newWindow" | "window";
  onlyTab: boolean;
}): DragOutRefusal | null {
  const panes = tabPanes(tab);
  if (panes.some((pane) => pane.kind === "home")) return "home";
  if (panes.some((pane) => pane.kind !== "local-terminal" && pane.kind !== "remote-terminal")) return "notTerminal";
  if (panes.some((pane) => tmuxView.has(pane.id))) return "tmuxView";
  if (!canMoveToWindow(tab, live)) return "notReady";
  if (onlyTab && destination === "newWindow") return "onlyTab";
  return null;
}

/** `dragOutRefusal` with this Window's live Terminals and tmux views. */
export function dragOutRefusalNow(tab: Tab, destination: "newWindow" | "window", onlyTab: boolean): DragOutRefusal | null {
  return dragOutRefusal(tab, { live: liveMoveTerminals.getState(), tmuxView: tmuxViewPanes, destination, onlyTab });
}

interface Fence {
  token: string;
  panes: Map<string, () => void>;
}

let fence: Fence | undefined;

export function receiveMoveFence(paneId: string, token: string) {
  if (fence?.token === token) fence.panes.get(paneId)?.();
}

export function movingSourcePane(paneId: string): boolean {
  return fence?.panes.has(paneId) ?? false;
}

/** Serialization can only reproduce complete UTF-8 characters and control sequences. */
export function atParserBoundary(xterm: XTerm): boolean {
  // xterm 6's public parser API has no state accessor. Check before moving so a
  // partially parsed sequence can finish in the original renderer on rollback.
  const { _core } = xterm as unknown as {
    _core: { _inputHandler: {
      _parser: { currentState: number; initialState: number };
      _utf8Decoder: { interim: Uint8Array };
    } };
  };
  const { _parser, _utf8Decoder } = _core._inputHandler;
  return _parser.currentState === _parser.initialState && _utf8Decoder.interim[0] === 0;
}

function renderComplete(xterm: XTerm): Promise<void> {
  return new Promise((resolve) => xterm.write("", resolve));
}

/** Moves `tab` to a new Window; one opened by a drop (`drop`) appears under the pointer. */
export function moveTabToNewWindow(tab: Tab, drop?: TabDrop): Promise<void> {
  return moveTab(tab, undefined, drop);
}

/** Moves `tab` into the open Window `label`, which shows it as its last tab. */
export function moveTabIntoWindow(tab: Tab, label: string): Promise<void> {
  return moveTab(tab, label);
}

async function moveTab(tab: Tab, into: string | undefined, drop?: TabDrop): Promise<void> {
  const live = liveMoveTerminals.getState();
  if (fence || !canMoveToWindow(tab, live) || tmuxViewIn(tab)) throw new Error("The tab is not ready to move");
  const token = crypto.randomUUID();
  const panes = tabPanes(tab);
  const moving = panes.flatMap((pane) => {
    const terminal = live.get(pane.id);
    return terminal ? [{ paneId: pane.id, ...terminal }] : [];
  });
  const ids = moving.map(({ id }) => id);
  const temporaryHosts = [...new Set(panes.flatMap((pane) =>
    "host" in pane && isTemporaryHost(pane.host) ? [pane.host.id] : []))];
  const preparation: Fence = { token, panes: new Map() };
  fence = preparation;
  const drained = Promise.all(moving.map(async ({ paneId, xterm }) => {
    await new Promise<void>((resolve) => preparation.panes.set(paneId, resolve));
    await renderComplete(xterm);
  }));
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await prepareTabMove(token, ids, temporaryHosts, into);
    await Promise.race([
      drained.then(() => drainTerminalWrites(ids)),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("The Terminal screen did not finish rendering")), 5000);
      }),
    ]);
    clearTimeout(deadline);
    const payload: TabMove = { tab: { ...tab, layout: movedTabLayout(tab.layout) }, panes: Object.fromEntries(moving.map(({ paneId, id, xterm, state }) => {
      if (!atParserBoundary(xterm)) throw new Error("The Terminal is parsing a partial sequence");
      const serializer = new SerializeAddon();
      serializer.activate(xterm);
      const buffer = xterm.buffer.active;
      const output = terminalOutputs.store.getState().get(paneId);
      return [paneId, {
        ...state(),
        id,
        grid: { cols: xterm.cols, rows: xterm.rows },
        screen: serializer.serialize(),
        scrollOffset: buffer.baseY - buffer.viewportY,
        log: output?.log ?? false,
        recording: output?.recording ?? false,
      } satisfies MovedPane];
    })) };
    await openTabMove(token, payload, drop);
  } catch (error) {
    await cancelTabMove(token).catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(deadline);
    fence = undefined;
  }
}

interface Incoming {
  move: TabMove;
  waiting: Set<string>;
  /** Settles once the move completes; it never settles if it fails. */
  ready: Promise<void>;
  finish(): void;
  /** The move failed before this Window asked to complete it. */
  fail(): void;
}

let incoming: Incoming | undefined;

/**
 * Settles `true` when the move completes, `false` when it fails; gives up after `giveUpAfter` ms.
 * A failed move's panes stay readable (`incomingPane`, so they never open Terminals of their own)
 * until `release`.
 */
function receive(move: TabMove, giveUpAfter?: number): {
  tab: Tab; settled: Promise<boolean>; ready: Promise<void>; release(): void;
} {
  const waiting = new Set(Object.keys(move.panes));
  let settle!: (completed: boolean) => void;
  const settled = new Promise<boolean>((resolve) => { settle = resolve; });
  const ready = settled.then((completed) => completed ? undefined : new Promise<never>(() => {}));
  let finishing = false;
  const entry: Incoming = {
    move,
    waiting,
    ready,
    finish() {
      finishing = true;
      void completeTabMove().then(() => settle(true), () => settle(false));
    },
    fail() {
      if (!finishing) settle(false);
    },
  };
  const timer = giveUpAfter === undefined ? undefined : setTimeout(() => entry.fail(), giveUpAfter);
  incoming = entry;
  if (waiting.size === 0) entry.finish();
  const release = () => {
    if (incoming === entry) incoming = undefined;
  };
  void settled.then((completed) => {
    clearTimeout(timer);
    if (completed) release();
  });
  return { tab: move.tab, settled, ready, release };
}

/** The payload is delivered only to the new Window, and exists only during the handoff. */
export async function incomingTabMove(): Promise<{ tab: Tab; ready: Promise<void> } | null> {
  const move = await readIncomingTabMove<TabMove>();
  if (!move) return null;
  // The native timeout closes a target that cannot adopt its tab.
  const { tab, ready } = receive(move);
  return { tab, ready };
}

/** Longer than the native handoff's own timeout, in case its failure notice never arrives. */
const adoptionTimeout = 20_000;

let arriving: { failed: boolean } | undefined;

/**
 * Reads the tab another Window is moving into this open one (after `onTabMovesIn` said so).
 * `settled` is `true` once it is this Window's, `false` if the move failed: the tab goes again,
 * then `release` lets another move in.
 */
export async function adoptIncomingTabMove(): Promise<{ tab: Tab; settled: Promise<boolean>; release(): void } | null> {
  if (incoming || arriving) return null;
  const marker = { failed: false };
  arriving = marker;
  try {
    const move = await readIncomingTabMove<TabMove>();
    if (!move || marker.failed) return null;
    const { tab, settled, release } = receive(move, adoptionTimeout);
    return { tab, settled, release };
  } finally {
    arriving = undefined;
  }
}

/** The Window moving a tab here gave up. */
export function incomingTabMoveFailed() {
  if (arriving) arriving.failed = true;
  incoming?.fail();
}

export function incomingPane(paneId: string): MovedPane | undefined {
  return incoming?.move.panes[paneId];
}

export function movedTerminalReady(paneId: string): Promise<void> | undefined {
  if (!incoming?.waiting.delete(paneId)) return;
  if (incoming.waiting.size === 0) incoming.finish();
  return incoming.ready;
}

type MovedScreen = Pick<MovedPane, "grid" | "screen" | "scrollOffset">;

const restoring = new WeakSet<XTerm>();

/** Whether `xterm` is parsing a restored screen, whose sequences (e.g. a clipboard write) must have no effect. */
export function restoringScreen(xterm: XTerm): boolean {
  return restoring.has(xterm);
}

/**
 * Treats what `xterm` parses as a restored screen (`restoringScreen`) until the returned function
 * runs: output a restarted app replays from a Durable Terminal.
 */
export function quietScreen(xterm: XTerm): () => void {
  restoring.add(xterm);
  return () => restoring.delete(xterm);
}

/** `onScreen` runs once the screen is written at its original size, before it reflows to this Window's. */
export async function restoreTerminalScreen(
  xterm: XTerm, moved: MovedScreen, signal: AbortSignal, onScreen?: () => void,
): Promise<void> {
  const { cols, rows } = xterm;
  const visible = Boolean(xterm.element?.offsetWidth);
  xterm.options.disableStdin = true;
  xterm.resize(moved.grid.cols, moved.grid.rows);
  restoring.add(xterm);
  try {
    await new Promise<void>((resolve) => xterm.write(moved.screen, resolve));
  } finally {
    restoring.delete(xterm);
  }
  signal.throwIfAborted();
  onScreen?.();
  if (visible) xterm.resize(cols, rows);
  xterm.scrollToLine(xterm.buffer.active.baseY - moved.scrollOffset);
  xterm.options.disableStdin = false;
}
