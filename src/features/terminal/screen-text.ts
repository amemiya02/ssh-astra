import type { IBuffer, Terminal } from "@xterm/xterm";
import type { HiddenRow } from "./buffer-fold";

/** Rows taken out of the normal buffer by a fold, by the line of the blank row left in their place. */
export type FoldedRows = ReadonlyMap<number, readonly HiddenRow[]>;

function* rowsOf(buffer: IBuffer, folds: FoldedRows): Generator<HiddenRow> {
  for (let line = 0; line < buffer.length; line++) {
    const hidden = folds.get(line);
    if (hidden) {
      yield* hidden;
      continue;
    }
    const row = buffer.getLine(line);
    if (row) yield row;
  }
}

/** Soft-wrapped rows joined into logical lines, trailing blanks dropped; empty lines at the end left out. */
function linesOf(rows: Iterable<HiddenRow>): string[] {
  const lines: string[] = [];
  let text = "";
  const iterator = rows[Symbol.iterator]();
  let next = iterator.next();
  while (!next.done) {
    const row = next.value;
    next = iterator.next();
    const wraps = !next.done && next.value.isWrapped;
    text += row.translateToString(!wraps);
    if (!wraps) {
      lines.push(text.replace(/[ \t]+$/, ""));
      text = "";
    }
  }
  while (lines.at(-1) === "") lines.pop();
  return lines;
}

/**
 * Everything a Terminal holds as plain text, for saving to a file: the normal
 * buffer with its screen history (folded output in full), then the screen of a
 * full-screen program that covers it, after an empty line. Reads without
 * changing the screen. Ends with a line break unless it is empty.
 */
export function screenText(xterm: Terminal, folds: FoldedRows = new Map()): string {
  const lines = linesOf(rowsOf(xterm.buffer.normal, folds));
  if (xterm.buffer.active.type === "alternate") {
    const screen = linesOf(rowsOf(xterm.buffer.alternate, new Map()));
    if (screen.length > 0) lines.push(...(lines.length > 0 ? [""] : []), ...screen);
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}
