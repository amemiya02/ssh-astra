import type { Terminal } from "@xterm/xterm";
import { commandMarkState, type CommandMarkColors } from "./command-decorations";
import type { CommandMark, CommandMarks } from "./command-marks";

/** A command taller than this many rows gets no range line: it would only run down the whole edge. */
export const maxCommandRangeRows = 500;

interface Options {
  colors: CommandMarkColors;
  enabled: boolean;
}

interface Range {
  mark: CommandMark;
  /** Normal-buffer lines, both included. */
  first: number;
  last: number;
}

function findLast<T>(items: readonly T[], matches: (item: T) => boolean): T | undefined {
  for (let i = items.length - 1; i >= 0; i--) if (matches(items[i]!)) return items[i];
}

/**
 * Draws a line in the Terminal's left padding beside the command under the
 * pointer, from its prompt to its last row of output (the cursor's row while
 * it runs), coloured by its state. Nothing is drawn in the alternate buffer or
 * for a command taller than `maxCommandRangeRows`.
 */
export function attachCommandRange(
  xterm: Terminal,
  marks: CommandMarks,
  options: Options & {
    /** Where the line goes and the pointer is followed; the Terminal's screen element by default. */
    parent?: HTMLElement;
  },
) {
  let { colors, enabled } = options;
  const surface = options.parent ?? xterm.element?.querySelector<HTMLElement>(".xterm-screen");
  /** The pointer's height on the page while it is over the Terminal. */
  let pointerY: number | undefined;
  let frame: number | undefined;
  let shown: { range: Range; top: number; height: number; color: string } | undefined;

  const element = document.createElement("div");
  element.className = "terminal-command-range";
  element.hidden = true;
  element.setAttribute("aria-hidden", "true");

  const rangeOf = (mark: CommandMark): Range | undefined => {
    const span = marks.span(mark);
    if (!span) return;
    const buffer = xterm.buffer.normal;
    const last = !span.end ? buffer.baseY + buffer.cursorY : span.end.column > 0 ? span.end.line : span.end.line - 1;
    return { mark, first: span.prompt, last: Math.max(last, span.prompt) };
  };

  const pick = (rowHeight: number, top: number) => {
    if (!enabled || pointerY === undefined || xterm.buffer.active.type !== "normal" || !(rowHeight > 0)) return;
    const row = Math.floor((pointerY - top) / rowHeight);
    if (row < 0 || row >= xterm.rows) return;
    const line = xterm.buffer.normal.viewportY + row;
    const mark = findLast(marks.commands(), (candidate) => candidate.line <= line);
    const range = mark && rangeOf(mark);
    if (!range || line > range.last || range.last - range.first + 1 > maxCommandRangeRows) return;
    return range;
  };

  const render = () => {
    frame = undefined;
    if (!surface) return;
    const rect = surface.getBoundingClientRect();
    const rowHeight = rect.height / xterm.rows;
    const range = pick(rowHeight, rect.top);
    const viewport = xterm.buffer.normal.viewportY;
    const from = range && Math.max(range.first, viewport) - viewport;
    const to = range && Math.min(range.last, viewport + xterm.rows - 1) - viewport;
    const next = range && from !== undefined && to !== undefined
      ? { range, top: from * rowHeight, height: (to - from + 1) * rowHeight, color: colors[commandMarkState(range.mark)] }
      : undefined;
    if (next?.range.mark === shown?.range.mark && next?.top === shown?.top && next?.height === shown?.height && next?.color === shown?.color) return;
    shown = next;
    element.hidden = !next;
    if (!next) return;
    if (element.parentElement !== surface) surface.append(element);
    element.style.top = `${next.top}px`;
    element.style.height = `${next.height}px`;
    element.style.setProperty("--command-mark-color", next.color);
  };

  // Moving the pointer or a burst of output asks many times a frame; look once.
  const schedule = () => {
    if (frame === undefined) frame = requestAnimationFrame(render);
  };
  /** Only a line that is (or could be) drawn needs another look. */
  const scheduleWhileHovered = () => {
    if (pointerY !== undefined || shown) schedule();
  };

  const onMove = (event: MouseEvent) => {
    pointerY = event.clientY;
    schedule();
  };
  const onLeave = () => {
    pointerY = undefined;
    schedule();
  };
  surface?.addEventListener("mousemove", onMove);
  surface?.addEventListener("mouseleave", onLeave);

  const subscriptions = [
    xterm.onScroll(scheduleWhileHovered),
    xterm.onResize(scheduleWhileHovered),
    xterm.buffer.onBufferChange(scheduleWhileHovered),
    // New output can reach the pointer's row, and a new font changes the row height.
    xterm.onRender(scheduleWhileHovered),
  ];
  const unsubscribe = marks.subscribe(scheduleWhileHovered);

  return {
    update(next: Options) {
      ({ colors, enabled } = next);
      scheduleWhileHovered();
    },
    dispose() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      unsubscribe();
      subscriptions.forEach((subscription) => subscription.dispose());
      surface?.removeEventListener("mousemove", onMove);
      surface?.removeEventListener("mouseleave", onLeave);
      element.remove();
    },
  };
}

export type CommandRange = ReturnType<typeof attachCommandRange>;
