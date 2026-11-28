import { useSyncExternalStore } from "react";
import { showToast } from "@/features/toasts/toastStore";

/**
 * Browse mode, the parts that need no xterm: its fixed keys, cursor moves and
 * selection, and which panes have it on (`browseModes`). The mode itself is
 * `xterm-browse-mode.ts`.
 */

/** A cell of the screen history: `row` counts from the top of the scrollback. */
export interface BrowsePosition {
  row: number;
  column: number;
}

export type BrowseMove = "left" | "right" | "up" | "down" | "pageUp" | "pageDown" | "lineStart" | "lineEnd" | "top" | "bottom";

export type BrowseAction =
  | { type: "move"; move: BrowseMove }
  /** Starts a selection at the cursor, or drops the one being made. */
  | { type: "select" }
  /** Copies the selection, or the cursor's row when nothing is selected. */
  | { type: "copy" }
  | { type: "find" }
  | { type: "findAgain"; direction: "next" | "previous" }
  | { type: "exit" };

const named: Record<string, BrowseAction> = {
  ArrowLeft: { type: "move", move: "left" },
  ArrowRight: { type: "move", move: "right" },
  ArrowUp: { type: "move", move: "up" },
  ArrowDown: { type: "move", move: "down" },
  PageUp: { type: "move", move: "pageUp" },
  PageDown: { type: "move", move: "pageDown" },
  Home: { type: "move", move: "lineStart" },
  End: { type: "move", move: "lineEnd" },
  Enter: { type: "copy" },
  Escape: { type: "exit" },
  "/": { type: "find" },
};

const letters: Record<string, BrowseAction> = {
  h: { type: "move", move: "left" },
  l: { type: "move", move: "right" },
  k: { type: "move", move: "up" },
  j: { type: "move", move: "down" },
  g: { type: "move", move: "top" },
  G: { type: "move", move: "bottom" },
  v: { type: "select" },
  y: { type: "copy" },
  n: { type: "findAgain", direction: "next" },
  N: { type: "findAgain", direction: "previous" },
  q: { type: "exit" },
};

/** What a key does in browse mode; `undefined` for every other key, which does nothing. */
export function browseAction(event: Pick<KeyboardEvent, "key" | "code" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">): BrowseAction | undefined {
  if (event.altKey || event.ctrlKey || event.metaKey) return undefined;
  const action = named[event.key];
  if (action) return action;
  // The layout's Latin letter, else the physical key's, so the keys work on any layout.
  const letter = /^[a-z]$/i.test(event.key) ? event.key.toLowerCase()
    : /^Key[A-Z]$/.test(event.code) ? event.code.slice(3).toLowerCase() : undefined;
  return letter === undefined ? undefined : letters[event.shiftKey ? letter.toUpperCase() : letter];
}

interface BrowseScreen {
  cols: number;
  /** Visible rows: a page. */
  rows: number;
  /** Rows in the screen history. */
  length: number;
  /** The last column with text on a row (0 when it is blank). */
  lineEnd(row: number): number;
}

const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max));

export function moveBrowseCursor({ row, column }: BrowsePosition, move: BrowseMove, { cols, rows, length, lineEnd }: BrowseScreen): BrowsePosition {
  const lastRow = length - 1;
  const at = (nextRow: number, nextColumn: number) => ({ row: clamp(nextRow, lastRow), column: clamp(nextColumn, cols - 1) });
  switch (move) {
    case "left": return at(row, column - 1);
    case "right": return at(row, column + 1);
    case "up": return at(row - 1, column);
    case "down": return at(row + 1, column);
    case "pageUp": return at(row - rows, column);
    case "pageDown": return at(row + rows, column);
    case "lineStart": return at(row, 0);
    case "lineEnd": return at(row, lineEnd(row));
    case "top": return at(0, 0);
    case "bottom": return at(lastRow, 0);
  }
}

/** The first visible row that shows `row`, moving the view from `viewportY` the least. */
export function viewportToShow(row: number, viewportY: number, rows: number): number {
  if (row < viewportY) return row;
  if (row >= viewportY + rows) return row - rows + 1;
  return viewportY;
}

/** xterm's `select` arguments for the cells from one position to the other, both included. */
export function selectionBetween(anchor: BrowsePosition, cursor: BrowsePosition, cols: number) {
  const [from, to] = [anchor, cursor].map(({ row, column }) => row * cols + column).sort((a, b) => a - b) as [number, number];
  return { column: from % cols, row: Math.floor(from / cols), length: to - from + 1 };
}

/** The panes whose Terminal is in browse mode, each with the way to end it. */
export function createBrowseModes() {
  const modes = new Map<string, () => void>();
  const listeners = new Set<() => void>();
  return {
    /** Browse mode turned on (`stop` ends it) or off (`null`) in a pane. */
    set(paneId: string, stop: (() => void) | null) {
      if (stop) modes.set(paneId, stop);
      else if (!modes.delete(paneId)) return;
      listeners.forEach((listener) => listener());
    },
    isOn: (paneId: string) => modes.has(paneId),
    stop: (paneId: string) => modes.get(paneId)?.(),
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Every pane of this Window in browse mode. */
export const browseModes = createBrowseModes();

export function useBrowseMode(paneId: string | undefined): boolean {
  return useSyncExternalStore(browseModes.subscribe, () => paneId !== undefined && browseModes.isOn(paneId));
}

/** Tells the user why something they asked to type went nowhere. */
export function refuseBrowseInput() {
  showToast((t) => t("terminal.browse.inputBlocked"));
}
