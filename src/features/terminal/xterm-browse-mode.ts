import type { IDisposable, IMarker, Terminal } from "@xterm/xterm";
import type { TerminalCommand } from "@/features/workspace/shortcuts";
import { browseAction, moveBrowseCursor, selectionBetween, viewportToShow, type BrowsePosition } from "./browse-mode";
import type { ScrollPin } from "./scroll-pin";

/**
 * Browse mode on one xterm: output keeps arriving but the view holds still
 * (`ScrollPin.freeze`), and a cursor of its own moves, selects and copies with a
 * fixed set of keys (`browseAction`). Leaving it shows the newest output again.
 *
 * While it is on nothing the user types reaches the shell: `key` takes every key
 * (XtermView's key handler hands them over after the input method rule), the
 * textarea is read-only so no input method composes into it, and every input
 * xterm marks as the user's (keys, pastes, composed text, mouse reports) is
 * dropped before it is sent. A program's queries are still answered. Input the
 * app types without xterm checks `active` itself.
 *
 * It works on the normal screen only, and ends when a program takes the alternate one.
 */
export interface BrowseMode {
  readonly active: boolean;
  /** False (and nothing changes) on the alternate screen. */
  start(): boolean;
  stop(): void;
  /** Every key event while active; it takes them all. `shortcut` is the Terminal shortcut the key matches. */
  key(event: KeyboardEvent, shortcut: TerminalCommand | null): void;
  /** Puts the cursor where the selection starts: find chose a match. */
  toSelection(): void;
  onChange(listener: () => void): IDisposable;
  dispose(): void;
}

interface Options {
  scrollPin: ScrollPin;
  copy(text: string): void;
  /** Opens find. */
  find(): void;
  /** Goes to find's next or previous match, when find has a query. */
  findAgain(direction: "next" | "previous"): void;
}

interface CoreService {
  triggerDataEvent(data: string, wasUserInput?: boolean): void;
}

const coreService = (xterm: Terminal) => (xterm as unknown as { _core: { coreService: CoreService } })._core.coreService;

/** A position kept by a marker, so it stays on its row as output arrives and old rows go. */
interface Mark {
  marker: IMarker;
  column: number;
}

export function attachBrowseMode(xterm: Terminal, { scrollPin, copy, find, findAgain }: Options): BrowseMode {
  const textarea = xterm.textarea;
  const listeners = new Set<() => void>();
  let active = false;
  let wasReadOnly = false;
  let release: (() => void) | undefined;
  let cursor: Mark | undefined;
  let anchor: Mark | undefined;
  let subscriptions: IDisposable[] = [];

  // Drop the user's input before xterm sends it; replies to the program's queries are not the user's.
  const service = coreService(xterm);
  const triggerDataEvent = service.triggerDataEvent;
  service.triggerDataEvent = function (this: CoreService, data, wasUserInput) {
    if (active && wasUserInput) return;
    triggerDataEvent.call(this, data, wasUserInput);
  };

  const buffer = () => xterm.buffer.active;
  const notify = () => listeners.forEach((listener) => listener());

  const mark = ({ row, column }: BrowsePosition): Mark | undefined => {
    const marker = xterm.registerMarker(row - (buffer().baseY + buffer().cursorY));
    return marker && { marker, column };
  };
  const position = (at: Mark | undefined): BrowsePosition | undefined =>
    at && !at.marker.isDisposed ? { row: at.marker.line, column: Math.min(at.column, xterm.cols - 1) } : undefined;

  const lineEnd = (row: number) => {
    const line = buffer().getLine(row);
    for (let column = xterm.cols - 1; line && column > 0; column--) {
      if (line.getCell(column)?.getChars()) return column;
    }
    return 0;
  };

  const placeCursor = (at: BrowsePosition) => {
    cursor?.marker.dispose();
    cursor = mark(at);
    if (!cursor) return;
    const decoration = xterm.registerDecoration({ marker: cursor.marker, x: at.column, width: 1, layer: "top" });
    decoration?.onRender((element) => {
      element.classList.add("terminal-browse-cursor");
      element.setAttribute("aria-hidden", "true");
    });
    const top = viewportToShow(at.row, buffer().viewportY, xterm.rows);
    if (top !== buffer().viewportY) xterm.scrollToLine(top);
    const from = position(anchor);
    if (from) {
      const { column, row, length } = selectionBetween(from, at, xterm.cols);
      xterm.select(column, row, length);
    }
  };

  /** The shell's cursor when it is in view, else the start of the last visible row. */
  const startPosition = (): BrowsePosition => {
    const { baseY, cursorY, cursorX, viewportY } = buffer();
    const shell = baseY + cursorY;
    return shell >= viewportY && shell < viewportY + xterm.rows
      ? { row: shell, column: Math.min(cursorX, xterm.cols - 1) }
      : { row: viewportY + xterm.rows - 1, column: 0 };
  };

  const dropAnchor = () => {
    anchor?.marker.dispose();
    anchor = undefined;
  };

  function stop() {
    if (!active) return;
    active = false;
    subscriptions.forEach((subscription) => subscription.dispose());
    subscriptions = [];
    dropAnchor();
    cursor?.marker.dispose();
    cursor = undefined;
    if (textarea) textarea.readOnly = wasReadOnly;
    release?.();
    release = undefined;
    scrollPin.toBottom();
    notify();
  }

  const act = (event: KeyboardEvent) => {
    const action = browseAction(event);
    const at = position(cursor) ?? startPosition();
    switch (action?.type) {
      case "move":
        placeCursor(moveBrowseCursor(at, action.move, { cols: xterm.cols, rows: xterm.rows, length: buffer().length, lineEnd }));
        return;
      case "select":
        if (anchor) {
          dropAnchor();
          xterm.clearSelection();
        } else {
          anchor = mark(at);
          placeCursor(at);
        }
        return;
      case "copy": {
        const text = xterm.hasSelection() ? xterm.getSelection() : buffer().getLine(at.row)?.translateToString(true);
        dropAnchor();
        if (text) copy(text);
        return;
      }
      case "find":
        find();
        return;
      case "findAgain":
        findAgain(action.direction);
        return;
      case "exit":
        stop();
        return;
    }
  };

  return {
    get active() {
      return active;
    },
    start() {
      if (active) return true;
      if (buffer().type !== "normal") return false;
      active = true;
      wasReadOnly = textarea?.readOnly ?? false;
      if (textarea) textarea.readOnly = true;
      release = scrollPin.freeze();
      subscriptions = [xterm.buffer.onBufferChange(({ type }) => { if (type !== "normal") stop(); })];
      placeCursor(startPosition());
      notify();
      return true;
    },
    stop,
    key(event, shortcut) {
      if (!active || event.type !== "keydown") return;
      if (shortcut === "browseMode") {
        event.preventDefault();
        stop();
        return;
      }
      if (shortcut === "find") {
        event.preventDefault();
        find();
        return;
      }
      // The web view's own chords (copy, select all; a paste is refused) keep their default.
      if (event.metaKey || event.ctrlKey) return;
      event.preventDefault();
      act(event);
    },
    toSelection() {
      const selected = active && xterm.getSelectionPosition();
      if (!selected) return;
      dropAnchor();
      placeCursor({ row: selected.start.y, column: selected.start.x });
    },
    onChange(listener) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    dispose() {
      stop();
      listeners.clear();
      Reflect.deleteProperty(service, "triggerDataEvent");
    },
  };
}
