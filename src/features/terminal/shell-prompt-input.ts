import type { IMarker, Terminal } from "@xterm/xterm";
import { isPlainCommandText } from "./history-suggestion";

/** The editable logical line delimited by the shell's primary prompt. */
export interface ShellPromptInput {
  text: string;
  cursorLine: number;
  cursorColumn: number;
  atEnd: boolean;
  marker: IMarker;
}

/** The input as the screen shows it up to the cursor, for Local echo. */
export interface RenderedPromptInput {
  /** The input from the prompt's end up to the cursor. */
  text: string;
  cursorLine: number;
  cursorColumn: number;
  /** The first column of the cursor's row that belongs to the input. */
  rowStart: number;
  marker: IMarker;
}

const maxInputColumns = 1_024;
type PendingEcho = { before: ShellPromptInput; expected?: string };

// Editing keys can redraw or reposition the line. An unknown control sequence
// can start a command or switch the shell editor to a different mode.
const editorKeys = new Set(["\t", "\x01", "\x02", "\x05", "\x06", "\x08", "\x0b", "\x15", "\x17", "\x7f"]);
const editorEscape = /^(?:\[[A-DFH]|O[A-DFH]|\[[13478]~)$/;

export function sameShellPromptInput(a: ShellPromptInput, b: ShellPromptInput): boolean {
  return a.marker === b.marker && a.cursorLine === b.cursorLine && a.cursorColumn === b.cursorColumn && a.text === b.text;
}

/** The cursor in xterm's OSC callback is positioned after the rendered prompt. */
export function trackShellPromptInput(xterm: Terminal) {
  let beforeInputMarker = false;
  let boundary: { marker: IMarker; column: number; prompt: string } | undefined;
  let pending: PendingEcho | undefined;
  let pendingWrites = 0;
  let previousConnectionWrites = 0;

  const clearBoundary = () => {
    beforeInputMarker = false;
    pending = undefined;
    boundary?.marker.dispose();
    boundary = undefined;
  };
  const osc = xterm.parser.registerOscHandler(6973, (data) => {
    if (previousConnectionWrites > 0) return false;
    if (data === "prompt" || data.startsWith("start;") || data.startsWith("end;")) {
      clearBoundary();
      beforeInputMarker = data === "prompt";
    } else if (data === "input" && beforeInputMarker) {
      beforeInputMarker = false;
      const buffer = xterm.buffer.active;
      const column = buffer.cursorX;
      const line = buffer.getLine(buffer.baseY + buffer.cursorY);
      if (buffer.type === "normal" && column < xterm.cols && line) {
        boundary = { column, marker: xterm.registerMarker(), prompt: line.translateToString(false, 0, column) };
      }
    }
    return false;
  });
  const bufferChange = xterm.buffer.onBufferChange(clearBoundary);
  // Reflow can move the prompt's ending column without emitting a new marker.
  const resize = xterm.onResize(clearBoundary);

  function renderedInput(): ShellPromptInput | undefined {
    if (!boundary || pendingWrites > 0 || boundary.marker.isDisposed) return;
    const buffer = xterm.buffer.active;
    const { marker, column, prompt } = boundary;
    const cursorLine = buffer.baseY + buffer.cursorY;
    const cursorColumn = buffer.cursorX;
    if (buffer.type !== "normal" || buffer.viewportY !== buffer.baseY || cursorLine < marker.line || cursorColumn >= xterm.cols) return;
    const first = buffer.getLine(marker.line);
    if (!first || first.translateToString(false, 0, column) !== prompt) return;
    const cell = buffer.getNullCell();
    let columns = 0;
    let text = "";
    for (let row = marker.line; row < buffer.length; row++) {
      const line = row === marker.line ? first : buffer.getLine(row);
      if (!line) return;
      const start = row === marker.line ? column : 0;
      const continues = buffer.getLine(row + 1)?.isWrapped;
      let end = Math.min(xterm.cols, line.length);
      if (!continues) {
        // Only renderer-confirmed soft wraps belong to the same input line.
        if (row < cursorLine) return;
        while (end > start && !line.getCell(end - 1, cell)?.getChars() && cell.getWidth() !== 0) end--;
      }
      columns += end - start;
      if (end < start || columns > maxInputColumns || (row === cursorLine && (cursorColumn < start || cursorColumn > end))) return;
      for (let i = start; i < end; i++) {
        const next = line.getCell(i, cell);
        if (!next || (!next.getChars() && next.getWidth() !== 0)) return;
      }
      text += line.translateToString(false, start, end);
      if (!continues) return { text, cursorLine, cursorColumn, atEnd: cursorLine === row && cursorColumn === end, marker };
    }
  }

  // Whatever echo is pending; text after the cursor (an autosuggestion) is left out.
  function renderedToCursor(): RenderedPromptInput | undefined {
    if (!boundary || boundary.marker.isDisposed) return;
    const buffer = xterm.buffer.active;
    const { marker, column, prompt } = boundary;
    const cursorLine = buffer.baseY + buffer.cursorY;
    const cursorColumn = buffer.cursorX;
    if (buffer.type !== "normal" || buffer.viewportY !== buffer.baseY || cursorLine < marker.line || cursorColumn >= xterm.cols) return;
    const first = buffer.getLine(marker.line);
    if (!first || first.translateToString(false, 0, column) !== prompt) return;
    let text = "";
    for (let row = marker.line; row <= cursorLine; row++) {
      const line = row === marker.line ? first : buffer.getLine(row);
      // Only renderer-confirmed soft wraps belong to the same input line.
      if (!line || (row < cursorLine && !buffer.getLine(row + 1)?.isWrapped)) return;
      const start = row === marker.line ? column : 0;
      const end = row === cursorLine ? cursorColumn : xterm.cols;
      if (end < start) return;
      text += line.translateToString(false, start, end);
      if (text.length > maxInputColumns) return;
    }
    return { text, cursorLine, cursorColumn, rowStart: cursorLine === marker.line ? column : 0, marker };
  }

  const reset = () => {
    clearBoundary();
    previousConnectionWrites = pendingWrites;
  };

  function read(): ShellPromptInput | undefined {
    const current = renderedInput();
    if (!pending || !current) return current;
    const { before, expected } = pending;
    if (expected !== undefined ? current.atEnd && current.text === expected : !sameShellPromptInput(current, before)) {
      pending = undefined;
      return current;
    }
  }

  return {
    read,
    rendered: renderedToCursor,
    /** Output is on its way into xterm, so the screen may be behind. */
    writing: () => pendingWrites > 0,
    observeInput(data: string): IMarker | undefined {
      const before = pending?.before ?? renderedInput();
      // Backspaces (DEL, or Ctrl-H on a Host set to send it) ahead of text replace the end of the line (a
      // completion); Backspaces alone are editor keys.
      // eslint-disable-next-line no-control-regex
      const erased = /^(?:\x7f+|\x08+)?/.exec(data)![0].length;
      const replacing = erased > 0 && erased < data.length;
      const typed = replacing ? data.slice(erased) : data;
      const text = typed.startsWith("\x1b[200~") && typed.endsWith("\x1b[201~") ? typed.slice(6, -6) : typed;
      const line = pending?.expected ?? (before?.atEnd ? before.text : undefined);
      const kept = replacing && line !== undefined ? [...line] : undefined;
      const previous = !kept ? line : kept.length >= erased ? kept.slice(0, kept.length - erased).join("") : undefined;
      // Require the complete echo of consecutive input before reading the line.
      if (before && previous !== undefined && (pending === undefined || pending.expected !== undefined) &&
        text && isPlainCommandText(previous + text)) {
        pending = { before, expected: previous + text };
        return before.marker;
      }
      if (before && !pending && !replacing && (isPlainCommandText(text) || editorKeys.has(data)
        || (data.startsWith("\x1b") && editorEscape.test(data.slice(1))))) {
        pending = { before };
        return before.marker;
      }
      reset();
    },
    // The transport can enqueue more output before xterm has moved its cursor.
    beforeWrite() { pendingWrites++; },
    afterWrite() {
      pendingWrites--;
      previousConnectionWrites = Math.max(0, previousConnectionWrites - 1);
      if (pending && pendingWrites === 0) read();
    },
    reset,
    dispose() {
      clearBoundary();
      osc.dispose();
      bufferChange.dispose();
      resize.dispose();
    },
  };
}
