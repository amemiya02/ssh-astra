import type { IDisposable, IMarker, Terminal } from "@xterm/xterm";
import { findScreenMatches, pressHintKey, screenHints, type ScreenHint, type ScreenMatch, type ScreenRow, type ScreenSelectPatterns } from "./screen-select";
import { rowText } from "./xterm-word-highlights";

/**
 * Screen select on one xterm: `start` labels the text worth copying in the
 * visible rows (`screen-select.ts`), drawn as decorations over the cells.
 * Typing a label selects that text in the Terminal and hands it to `choose`
 * (upper case: to paste too); Esc, any other key, a click or leaving the
 * Terminal ends it. While it is on, `key` takes every key, so none reaches the
 * shell, and the textarea is read-only so no input method composes into it.
 * It never scrolls, so the scroll pin is left as it was.
 */
export interface ScreenSelect {
  readonly active: boolean;
  /** Labels the visible text; false (and nothing shown) when nothing on the screen matches. */
  start(): boolean;
  stop(): void;
  /** Every key event while active; it takes them all. */
  key(event: KeyboardEvent): void;
  onChange(listener: () => void): IDisposable;
  dispose(): void;
}

interface Options {
  patterns(): ScreenSelectPatterns;
  /** The chosen text, now the Terminal's selection; `paste` when typed in upper case. */
  choose(text: string, paste: boolean): void;
}

const modifierKeys = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock", "Fn", "OS"]);

/** The label letter a key types: the layout's Latin letter, else the physical key's. */
function hintLetter(event: KeyboardEvent): string | undefined {
  if (event.ctrlKey || event.metaKey || event.altKey) return undefined;
  const letter = /^[a-z]$/i.test(event.key) ? event.key.toLowerCase()
    : /^Key[A-Z]$/.test(event.code) ? event.code.slice(3).toLowerCase() : undefined;
  return letter && (event.shiftKey ? letter.toUpperCase() : letter);
}

export function attachScreenSelect(xterm: Terminal, { patterns, choose }: Options): ScreenSelect {
  const textarea = xterm.textarea;
  const listeners = new Set<() => void>();
  let active = false;
  let hints: ScreenHint[] = [];
  /** The rows the hints were found on: the first visible buffer row. */
  let top = 0;
  let typed = "";
  let markers: IMarker[] = [];
  let frame: number | undefined;
  let wasReadOnly = false;
  let subscriptions: IDisposable[] = [];

  const visibleRows = (): ScreenRow[] => {
    const buffer = xterm.buffer.active;
    top = buffer.viewportY;
    const rows: ScreenRow[] = [];
    for (let row = top; row < Math.min(buffer.length, top + xterm.rows); row++) {
      const { text, columns } = rowText(buffer, row, xterm.cols);
      rows.push({ text, columns: [...columns, xterm.cols], wrapped: buffer.getLine(row)?.isWrapped ?? false });
    }
    return rows;
  };

  const clear = () => {
    markers.forEach((marker) => marker.dispose());
    markers = [];
  };

  const styleText = (element: HTMLElement) => {
    element.style.fontFamily = xterm.options.fontFamily ?? "monospace";
    element.style.fontSize = `${xterm.options.fontSize}px`;
    element.style.lineHeight = `${element.style.height}`;
  };

  const decorate = (row: number, x: number, width: number, render: (element: HTMLElement) => void) => {
    const buffer = xterm.buffer.active;
    const marker = xterm.registerMarker(top + row - buffer.baseY - buffer.cursorY);
    if (!marker) return;
    markers.push(marker);
    const decoration = xterm.registerDecoration({ marker, x, width: Math.max(1, Math.min(width, xterm.cols - x)), layer: "top" });
    decoration?.onRender(render);
  };

  /** The cells of a match, one span per row it is on. */
  const spans = ({ start, end }: ScreenMatch) => {
    const result: { row: number; x: number; width: number }[] = [];
    for (let row = start.row; row <= end.row; row++) {
      const x = row === start.row ? start.column : 0;
      const last = row === end.row ? end.column : xterm.cols;
      if (last > x) result.push({ row, x, width: last - x });
    }
    return result;
  };

  const paint = () => {
    clear();
    const prefix = typed.toLowerCase();
    for (const { label, matches } of hints) {
      if (!label.startsWith(prefix)) continue;
      for (const match of matches) {
        for (const { row, x, width } of spans(match)) {
          decorate(row, x, width, (element) => {
            element.classList.add("terminal-screen-hint-match");
            element.setAttribute("aria-hidden", "true");
          });
        }
        decorate(match.start.row, match.start.column, label.length, (element) => {
          if (element.dataset.label === label) return;
          element.dataset.label = label;
          element.classList.add("terminal-screen-hint");
          element.setAttribute("aria-hidden", "true");
          styleText(element);
          const done = document.createElement("span");
          done.className = "terminal-screen-hint-typed";
          done.textContent = label.slice(0, prefix.length);
          element.replaceChildren(done, label.slice(prefix.length));
        });
      }
    }
  };

  const notify = () => listeners.forEach((listener) => listener());

  const scan = () => {
    hints = screenHints(findScreenMatches(visibleRows(), patterns()));
    if (!hints.some(({ label }) => label.startsWith(typed.toLowerCase()))) typed = "";
  };

  /** The screen changed under the labels: label it again. */
  const rescan = () => {
    frame = undefined;
    if (!active) return;
    scan();
    if (hints.length) paint();
    else stop();
  };
  const schedule = () => {
    if (active && frame === undefined) frame = requestAnimationFrame(rescan);
  };

  function stop() {
    if (!active) return;
    active = false;
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    subscriptions.forEach((subscription) => subscription.dispose());
    subscriptions = [];
    clear();
    hints = [];
    typed = "";
    if (textarea) textarea.readOnly = wasReadOnly;
    notify();
  }

  const select = (match: ScreenMatch) => {
    const length = (match.end.row - match.start.row) * xterm.cols + match.end.column - match.start.column;
    xterm.select(match.start.column, top + match.start.row, length);
  };

  const leave = () => stop();

  return {
    get active() {
      return active;
    },
    start() {
      if (active) return true;
      typed = "";
      scan();
      if (!hints.length) return false;
      active = true;
      wasReadOnly = textarea?.readOnly ?? false;
      if (textarea) textarea.readOnly = true;
      textarea?.addEventListener("blur", leave);
      xterm.element?.addEventListener("mousedown", leave, true);
      subscriptions = [
        xterm.onWriteParsed(schedule), xterm.onScroll(schedule), xterm.onResize(schedule), xterm.buffer.onBufferChange(schedule),
        { dispose: () => textarea?.removeEventListener("blur", leave) },
        { dispose: () => xterm.element?.removeEventListener("mousedown", leave, true) },
      ];
      paint();
      notify();
      return true;
    },
    stop,
    key(event) {
      if (!active || event.type !== "keydown") return;
      event.preventDefault();
      if (modifierKeys.has(event.key)) return;
      if (event.key === "Backspace" && !event.ctrlKey && !event.metaKey && !event.altKey) {
        typed = typed.slice(0, -1);
        paint();
        return;
      }
      const letter = hintLetter(event);
      if (letter === undefined) {
        stop();
        return;
      }
      const result = pressHintKey(hints, typed, letter);
      if (!result) return;
      if ("typed" in result) {
        typed = result.typed;
        paint();
        return;
      }
      const { chosen, paste } = result;
      stop();
      select(chosen.matches.at(-1)!);
      choose(chosen.text, paste);
    },
    onChange(listener) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    dispose() {
      stop();
      listeners.clear();
    },
  };
}
