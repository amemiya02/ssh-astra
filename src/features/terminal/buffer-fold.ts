import type { IBufferLine, IMarker, Terminal } from "@xterm/xterm";

/**
 * xterm.js has no way to hide rows, so folding takes them out of its normal
 * buffer and puts them back later. This file is the only place that does: it
 * depends on xterm's internal buffer (the version is pinned in package.json and
 * `command-folds.test.ts` covers it).
 */

/** A buffer row taken out of the screen, read like any other row. */
export type HiddenRow = Pick<IBufferLine, "isWrapped" | "translateToString">;

interface Row extends HiddenRow {
  isWrapped: boolean;
}

interface Rows {
  readonly length: number;
  get(index: number): Row | undefined;
  set(index: number, row: Row): void;
  push(row: Row): void;
  splice(start: number, deleteCount: number, ...rows: Row[]): void;
}

interface Buffer {
  lines: Rows;
  ybase: number;
  ydisp: number;
  y: number;
  scrollTop: number;
  scrollBottom: number;
  getNullCell(): unknown;
  getBlankLine(attr: unknown, isWrapped?: boolean): Row;
  addMarker(line: number): IMarker;
}

interface Core {
  buffers: { normal: Buffer; active: Buffer };
  _bufferService: { rows: number; isUserScrolling: boolean; _onScroll: { fire(ydisp: number): void } };
  _inputHandler: { _onCursorMove: { fire(): void } };
}

const core = (xterm: Terminal) => (xterm as unknown as { _core: Core })._core;

/**
 * The scroll offset, the scrollbar and the screen follow the changed buffer.
 * The cursor's line moved with the rows above it: reporting that also drops the
 * search addon's copy of the rows.
 */
function changed(xterm: Terminal, buffer: Buffer) {
  const { _bufferService: service, _inputHandler: input, buffers } = core(xterm);
  input._onCursorMove.fire();
  if (buffers.active !== buffer) return;
  service.isUserScrolling = buffer.ydisp < buffer.ybase;
  service._onScroll.fire(buffer.ydisp);
  xterm.refresh(0, xterm.rows - 1);
}

const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max));

/**
 * Takes normal-buffer rows `first`..`last` (both above the cursor, `last` > `first`)
 * out of the screen, leaving one blank row at `first`. Gives that row's marker
 * and the rows taken out, which `showRows` puts back. Markers on the rows after
 * `first` are disposed; markers below move up.
 */
export function hideRows(xterm: Terminal, first: number, last: number): { marker: IMarker; rows: HiddenRow[] } | undefined {
  const buffer = core(xterm).buffers.normal;
  const { lines } = buffer;
  const rows = core(xterm)._bufferService.rows;
  const cursor = buffer.ybase + buffer.y;
  if (first < 0 || last <= first || last >= cursor) return;
  // A scroll region would not move with the rows around it.
  if (last >= buffer.ybase && (buffer.scrollTop !== 0 || buffer.scrollBottom !== rows - 1)) return;
  const hidden: Row[] = [];
  for (let row = first; row <= last; row++) hidden.push(lines.get(row)!);
  const removed = last - first;
  const atBottom = buffer.ydisp >= buffer.ybase;
  const top = buffer.ydisp;

  lines.set(first, buffer.getBlankLine(buffer.getNullCell()));
  lines.splice(first + 1, removed);
  // The screen keeps its height; rows it lacks come in blank at the bottom.
  while (lines.length < rows) lines.push(buffer.getBlankLine(buffer.getNullCell()));
  buffer.ybase = lines.length - rows;
  buffer.y = cursor - removed - buffer.ybase;
  buffer.ydisp = atBottom ? buffer.ybase : clamp(top > last ? top - removed : Math.min(top, first), buffer.ybase);
  const marker = buffer.addMarker(first);
  changed(xterm, buffer);
  return { marker, rows: hidden };
}

/**
 * Puts rows from `hideRows` back in place of the blank row at `line`. The view
 * keeps its top row unless it was at the bottom and `followBottom` is set.
 */
export function showRows(xterm: Terminal, line: number, hidden: readonly HiddenRow[], followBottom: boolean) {
  const buffer = core(xterm).buffers.normal;
  const { lines } = buffer;
  const rows = core(xterm)._bufferService.rows;
  if (line < 0 || line >= lines.length || hidden.length === 0) return;
  const [first, ...rest] = hidden as Row[];
  const before = lines.length;
  const atBottom = buffer.ydisp >= buffer.ybase;
  const top = buffer.ydisp;

  lines.set(line, first!);
  // A full screen history drops its oldest rows to make room.
  lines.splice(line + 1, 0, ...rest);
  const trimmed = before + rest.length - lines.length;
  buffer.ybase = lines.length - rows;
  buffer.ydisp = followBottom && atBottom
    ? buffer.ybase
    : clamp((top > line ? top + rest.length : top) - trimmed, buffer.ybase);
  changed(xterm, buffer);
}

