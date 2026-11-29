import type { Terminal } from "@xterm/xterm";
import { outputTimeLabel, type OutputTimeFormat, type OutputTimes } from "./output-times";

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
  let frame: number | undefined;
  const rows: HTMLElement[] = [];

  const render = () => {
    frame = undefined;
    const shown = format;
    if (!shown) return;
    while (rows.length < xterm.rows) {
      const row = document.createElement("div");
      row.className = "terminal-time-row";
      column.append(row);
      rows.push(row);
    }
    while (rows.length > xterm.rows) rows.pop()!.remove();
    const screen = xterm.element?.querySelector(".xterm-screen");
    const screenBox = screen?.getBoundingClientRect();
    const columnBox = column.getBoundingClientRect();
    const rowHeight = screenBox ? screenBox.height / xterm.rows : 0;
    const top = screenBox ? screenBox.top - columnBox.top : 0;
    const buffer = xterm.buffer.normal;
    const normal = xterm.buffer.active.type === "normal";
    const commands = shown === "sinceCommand" ? times.commandSource()?.commands() ?? [] : [];
    rows.forEach((row, index) => {
      const line = buffer.viewportY + index;
      const time = normal && !buffer.getLine(line)?.isWrapped ? times.timeAt(line) : undefined;
      const text = time === undefined ? "" : outputTimeLabel(time, line, shown, commands);
      if (row.textContent !== text) row.textContent = text;
      row.style.top = `${top + index * rowHeight}px`;
      row.style.height = `${rowHeight}px`;
      row.style.lineHeight = `${rowHeight}px`;
    });
  };

  const schedule = () => {
    if (frame === undefined) frame = requestAnimationFrame(render);
  };

  const subscriptions = [
    xterm.onRender(schedule),
    xterm.onScroll(schedule),
    xterm.onResize(schedule),
    xterm.onWriteParsed(schedule),
    xterm.buffer.onBufferChange(schedule),
  ];
  const unsubscribe = times.onCommandSource(schedule);
  schedule();

  return {
    update(next: { format: OutputTimeFormat | undefined }) {
      format = next.format;
      if (!format) rows.splice(0).forEach((row) => row.remove());
      schedule();
    },
    dispose() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      subscriptions.forEach((subscription) => subscription.dispose());
      unsubscribe();
      rows.splice(0).forEach((row) => row.remove());
    },
  };
}
