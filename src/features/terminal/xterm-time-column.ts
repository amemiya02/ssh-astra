import type { Terminal } from "@xterm/xterm";
import { outputTimeLabel, type OutputTimeFormat, type OutputTimes } from "./output-times";
import { createFrameScheduler, disposeAll } from "./xterm-helpers";

/**
 * Draws the time column into `column`, an element beside the Terminal's
 * screen: one row per screen row, level with it, saying when that row's
 * output arrived (`OutputTimes`). Rows continuing a wrapped line, rows with no
 * known time and every row of a full-screen program stay blank. Redrawn at
 * most once a frame, after output, scrolling, a resize, a buffer switch or a
 * command starting. With no `format` (the column is off) it draws nothing.
 */
export function attachTimeColumn(
  xterm: Terminal,
  times: OutputTimes,
  column: HTMLElement,
  options: { format: OutputTimeFormat | undefined },
) {
  let { format } = options;
  const rows: HTMLElement[] = [];
  let geometryDirty = true;
  let cachedTop = 0;
  let cachedRowHeight = 0;
  let appliedTop = Number.NaN;
  let appliedRowHeight = Number.NaN;

  const measureGeometry = () => {
    const screen = xterm.element?.querySelector(".xterm-screen");
    const screenBox = screen?.getBoundingClientRect();
    const columnBox = column.getBoundingClientRect();
    cachedRowHeight = screenBox && xterm.rows > 0 ? screenBox.height / xterm.rows : 0;
    cachedTop = screenBox ? screenBox.top - columnBox.top : 0;
    geometryDirty = false;
  };

  const render = () => {
    const shown = format;
    if (!shown) return;
    let rowsChanged = false;
    while (rows.length < xterm.rows) {
      const row = document.createElement("div");
      row.className = "terminal-time-row";
      column.append(row);
      rows.push(row);
      rowsChanged = true;
    }
    while (rows.length > xterm.rows) {
      rows.pop()!.remove();
      rowsChanged = true;
    }
    if (geometryDirty || rowsChanged) measureGeometry();
    const layoutChanged = rowsChanged || cachedTop !== appliedTop || cachedRowHeight !== appliedRowHeight;
    if (layoutChanged) {
      appliedTop = cachedTop;
      appliedRowHeight = cachedRowHeight;
    }

    const buffer = xterm.buffer.normal;
    const normal = xterm.buffer.active.type === "normal";
    const commands = shown === "sinceCommand" ? times.commandSource()?.commands() ?? [] : [];
    const heightCss = `${cachedRowHeight}px`;
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]!;
      const line = buffer.viewportY + index;
      const time = normal && !buffer.getLine(line)?.isWrapped ? times.timeAt(line) : undefined;
      const text = time === undefined ? "" : outputTimeLabel(time, line, shown, commands);
      if (row.textContent !== text) row.textContent = text;
      if (layoutChanged) {
        row.style.top = `${cachedTop + index * cachedRowHeight}px`;
        row.style.height = heightCss;
        row.style.lineHeight = heightCss;
      }
    }
  };

  const frames = createFrameScheduler(render);
  const { schedule } = frames;

  const invalidateGeometry = () => {
    geometryDirty = true;
    schedule();
  };

  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(invalidateGeometry) : undefined;
  observer?.observe(column);
  if (xterm.element) observer?.observe(xterm.element);

  const subscriptions = [
    xterm.onRender(schedule),
    xterm.onScroll(schedule),
    xterm.onResize(invalidateGeometry),
    xterm.onWriteParsed(schedule),
    xterm.buffer.onBufferChange(schedule),
  ];
  const unsubscribe = times.onCommandSource(schedule);
  schedule();

  return {
    update(next: { format: OutputTimeFormat | undefined }) {
      format = next.format;
      geometryDirty = true;
      appliedTop = Number.NaN;
      appliedRowHeight = Number.NaN;
      if (!format) rows.splice(0).forEach((row) => row.remove());
      schedule();
    },
    dispose() {
      frames.cancel();
      observer?.disconnect();
      disposeAll(subscriptions);
      unsubscribe();
      rows.splice(0).forEach((row) => row.remove());
    },
  };
}
