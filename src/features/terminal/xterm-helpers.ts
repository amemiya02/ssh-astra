import type { IBuffer, IBufferLine, IDisposable, IMarker, Terminal } from "@xterm/xterm";

/** Registers an xterm marker anchored to absolute buffer `row`. */
export function registerRowMarker(
  xterm: Terminal,
  row: number,
  buffer: IBuffer = xterm.buffer.active,
): IMarker | undefined {
  return xterm.registerMarker(row - buffer.baseY - buffer.cursorY) as IMarker | undefined;
}

/** Coalesces repeated requests into at most one `requestAnimationFrame` callback per frame. */
export function createFrameScheduler(run: () => void) {
  let frame: number | undefined;
  return {
    schedule() {
      if (frame === undefined) {
        frame = requestAnimationFrame(() => {
          frame = undefined;
          run();
        });
      }
    },
    cancel() {
      if (frame !== undefined) {
        cancelAnimationFrame(frame);
        frame = undefined;
      }
    },
  };
}

/** Applies xterm's current font family, font size, and foreground color to a DOM decoration element. */
export function applyXtermTextStyle(element: HTMLElement, xterm: Terminal): void {
  const { fontFamily, fontSize, theme } = xterm.options;
  Object.assign(element.style, {
    fontFamily: fontFamily ?? "",
    fontSize: fontSize ? `${fontSize}px` : "",
    color: theme?.foreground ?? "",
  });
}

/**
 * Translates one buffer row in a logical wrapped line, stripping the blank cell xterm leaves
 * at the right margin when a double-width glyph wraps to `next`.
 */
export function wrappedRowText(
  line: IBufferLine,
  next: IBufferLine | undefined,
  cols: number,
  maxColumns = cols,
): { text: string; wraps: boolean } {
  const wraps = next?.isWrapped === true;
  let columns = Math.min(cols, line.length);
  if (wraps && columns <= maxColumns && next.getCell(0)?.getWidth() === 2) {
    const lastCell = line.getCell(columns - 1);
    // xterm leaves an empty cell if a wide glyph has to wrap to the next row.
    if (lastCell?.getCode() === 0 && lastCell.getWidth() === 1) columns--;
  }
  return {
    text: line.translateToString(!wraps, 0, Math.min(columns, maxColumns)),
    wraps,
  };
}

/** Last element matching `predicate`, scanning from the end. */
export function findLast<T>(items: readonly T[], predicate: (item: T) => boolean): T | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    if (predicate(items[i]!)) return items[i];
  }
}

/** True when bracketed paste mode is enabled and not overridden by xterm options. */
export function isBracketedPaste(xterm: Terminal): boolean {
  return xterm.modes.bracketedPasteMode && !xterm.options.ignoreBracketedPasteMode;
}

/** Disposes every item in `disposables`. */
export function disposeAll(disposables: readonly IDisposable[]): void {
  for (const item of disposables) item.dispose();
}
