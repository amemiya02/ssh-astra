import type { Terminal } from "@xterm/xterm";
import type { TerminalId, TerminalSize } from "@/lib/ipc/terminal";

/** How long the width must stay put before a long screen reflows to it. */
export const COLUMN_SETTLE_MS = 100;
/** Below this many lines of normal-screen history a reflow is cheap, so the width applies at once. */
export const SHORT_HISTORY_ROWS = 200;
/** The least time between two sizes sent to the backend; the last one always goes. */
export const RESIZE_SEND_MS = 50;

/** How long after the Window's chrome changes a new Terminal size is the chrome's, not the user's. */
export const CHROME_SETTLE_MS = 300;

let chromeChanges = 0;

/**
 * The app is about to change its chrome around every Terminal at once (Focus mode): sizes
 * measured in the next `CHROME_SETTLE_MS` show no size overlay, as for a `quiet` fit.
 */
export function holdSizeOverlays(): void {
  chromeChanges++;
  setTimeout(() => { chromeChanges--; }, CHROME_SETTLE_MS);
}

const sameSize = (a: TerminalSize, b: TerminalSize) => a.cols === b.cols && a.rows === b.rows;

/**
 * Fits the screen to `measure()` (`undefined` while hidden: nothing is computed then). Rows
 * apply at once; a new column count reflows the history, so it waits until the width settles,
 * unless the history is short or the screen was hidden until now. Calls `xterm.resize` at the
 * moment, so its wrappers (Command mark folds) run. `onSize` hears each new size it measures,
 * before the columns settle (the status bar's readout). `resized` marks a new size of a screen
 * already shown (the size overlay), but not one from a `quiet` fit: the app's own chrome beside
 * the screen changed (the Snippet bar), not the user; nor one measured while `holdSizeOverlays` holds.
 */
export function createScreenResizer(
  xterm: Terminal, measure: () => TerminalSize | undefined, onSize?: (size: TerminalSize, resized: boolean) => void,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Measured last time: a screen just shown (or measured first) is not being dragged, so it fits at once. */
  let shown = false;
  let measured: TerminalSize | undefined;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const apply = (size: TerminalSize) => {
    if (!sameSize(size, xterm)) xterm.resize(size.cols, size.rows);
  };
  return {
    fit({ quiet = false }: { quiet?: boolean } = {}) {
      const size = measure();
      const wasShown = shown;
      shown = size !== undefined;
      if (!size) return;
      const previous = measured;
      measured = size;
      if (!previous || !sameSize(previous, size)) onSize?.(size, wasShown && previous !== undefined && !quiet && chromeChanges === 0);
      if (!wasShown || size.cols === xterm.cols || xterm.buffer.normal.length < SHORT_HISTORY_ROWS) {
        cancel();
        apply(size);
        return;
      }
      if (size.rows !== xterm.rows) xterm.resize(xterm.cols, size.rows);
      cancel();
      timer = setTimeout(() => {
        timer = undefined;
        const settled = measure();
        if (settled) apply(settled);
      }, COLUMN_SETTLE_MS);
    },
    dispose: cancel,
  };
}

/**
 * Sends a Terminal's size to its backend: nothing before `attach` (which sends the size then),
 * at most one size per `RESIZE_SEND_MS` and one at a time, always ending with the latest.
 */
export function coalesceResizes(send: (id: TerminalId, size: TerminalSize) => Promise<unknown>) {
  let target: TerminalId | undefined;
  let latest: TerminalSize | undefined;
  let sent: TerminalSize | undefined;
  let sending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    if (target === undefined || sending || timer !== undefined || !latest) return;
    if (sent && sameSize(sent, latest)) return;
    const id = target;
    const size = latest;
    sent = size;
    sending = true;
    void Promise.resolve(send(id, size)).catch(() => undefined).finally(() => {
      sending = false;
      if (target === undefined) return;
      if (target !== id) {
        flush();
        return;
      }
      timer = setTimeout(() => {
        timer = undefined;
        flush();
      }, RESIZE_SEND_MS);
    });
  };
  const detach = () => {
    target = undefined;
    sent = undefined;
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    /** The backend is ready for sizes: send it `size` now. */
    attach(id: TerminalId, size: TerminalSize) {
      detach();
      target = id;
      latest = size;
      flush();
    },
    request(size: TerminalSize) {
      latest = size;
      flush();
    },
    detach,
  };
}

export type ResizeSender = ReturnType<typeof coalesceResizes>;
