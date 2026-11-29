import type { IMarker, Terminal } from "@xterm/xterm";

/** Rows from `marker`'s line on, until the next span, started with output that arrived at `time`. */
interface Span {
  marker: IMarker;
  /** Epoch ms; `null` for output that did not just arrive (a replay). */
  time: number | null;
}

/**
 * When each normal-buffer row of a Terminal started, for the time column.
 * The core stamps output as it arrives (`outputTime`, at most one every
 * 100 ms); `arrived` puts each stamp in xterm's write queue, so it applies to
 * the output written after it. A row takes the time current when output is
 * first printed on it: a row a line feed made and output reached later takes
 * the later time. Rows written before any stamp (a restored or moved screen)
 * or after `arrived(null)` (a replay) have none, and so do full-screen
 * programs' rows.
 *
 * Times are kept as spans, one marker where the time changes, so a burst of
 * output costs one marker. Trimmed screen history disposes its markers and the
 * spans go with them; the rows a trimmed span still covers keep its time.
 */
export function attachOutputTimes(xterm: Terminal) {
  const spans: Span[] = [];
  let commandSource: CommandStartSource | undefined;
  let stopCommands: (() => void) | undefined;
  const commandListeners = new Set<() => void>();
  /** The output being written now arrived at this time. */
  let current: number | null = null;
  /** The time of rows above the first span, once a span started in trimmed history. */
  let head: number | null = null;

  const full = () => xterm.buffer.normal.length >= xterm.rows + (xterm.options.scrollback ?? 0);
  const cursorLine = () => xterm.buffer.normal.baseY + xterm.buffer.normal.cursorY;
  const blank = (line: number) => (xterm.buffer.normal.getLine(line)?.translateToString(true) ?? "") === "";
  const lastTime = () => spans.at(-1)?.time ?? (full() ? head : null);

  /** Rows from normal-buffer `line` on (the cursor's or above) started at `time`. */
  const settle = (line: number, time: number | null) => {
    if (xterm.buffer.active.type !== "normal") return;
    const last = spans.at(-1);
    if (last && last.marker.line === line) {
      last.time = time;
      return;
    }
    if ((last && last.marker.line > line) || time === lastTime()) return;
    const marker = xterm.registerMarker(line - cursorLine());
    const span: Span = { marker, time };
    spans.push(span);
    marker.onDispose(() => {
      const index = spans.indexOf(span);
      if (index === -1) return;
      spans.splice(index, 1);
      // Trimmed from a full history: the rows it covered below the trim keep its time.
      if (index === 0) head = full() ? span.time : null;
    });
  };

  /**
   * Back from a full-screen program, whose output arrived at this time: the
   * cursor's row starts now. xterm restores the cursor only after it reports
   * the switch, so the row is known at the next line feed or switch.
   */
  let returned: { time: number | null } | undefined;
  const settleReturn = (line: number) => {
    if (!returned) return;
    const { time } = returned;
    returned = undefined;
    settle(line, time);
  };

  // A line feed starts a row with the time of the output now being written.
  const lineFeed = xterm.onLineFeed(() => {
    if (xterm.buffer.active.type !== "normal") return;
    settleReturn(cursorLine() - 1);
    if (current !== lastTime()) settle(cursorLine(), current);
  });

  /** Output from here on arrived at `time`; a row a line feed left blank takes it too. */
  const apply = (time: number | null) => {
    current = time;
    if (xterm.buffer.active.type !== "normal" || !blank(cursorLine())) return;
    returned = undefined;
    settle(cursorLine(), time);
  };

  const bufferChange = xterm.buffer.onBufferChange((buffer) => {
    returned = buffer.type === "normal" ? { time: current } : undefined;
  });

  return {
    /** The output written after this arrived at `at` (epoch ms), or did not just arrive (`null`). */
    arrived(at: number | null) {
      xterm.write("", () => apply(at));
    },
    /** When normal-buffer row `line` started, if it is known. */
    timeAt(line: number): number | undefined {
      if (line < 0 || line > cursorLine()) return;
      if (returned && line === cursorLine()) return returned.time ?? undefined;
      let low = 0;
      let high = spans.length - 1;
      let found: Span | undefined;
      while (low <= high) {
        const middle = (low + high) >> 1;
        const span = spans[middle]!;
        if (span.marker.line <= line) {
          found = span;
          low = middle + 1;
        } else high = middle - 1;
      }
      const time = found ? found.time : full() ? head : null;
      return time ?? undefined;
    },
    /** How many times it holds; bounded by the screen history's rows. */
    retained: () => spans.length,
    /** The commands `sinceCommand` counts from, from the Terminal's backend (its Command marks). */
    followCommands(source: CommandStartSource) {
      stopCommands?.();
      commandSource = source;
      const changed = () => commandListeners.forEach((listener) => listener());
      stopCommands = source.subscribe(changed);
      changed();
      return () => {
        if (commandSource !== source) return;
        stopCommands?.();
        stopCommands = undefined;
        commandSource = undefined;
      };
    },
    commandSource: () => commandSource,
    /** Calls `listener` when a command starts, ends or leaves the history, or the source changes. */
    onCommandSource(listener: () => void): () => void {
      commandListeners.add(listener);
      return () => commandListeners.delete(listener);
    },
    dispose() {
      stopCommands?.();
      commandListeners.clear();
      lineFeed.dispose();
      bufferChange.dispose();
      spans.splice(0).forEach((span) => span.marker.dispose());
    },
  };
}

export type OutputTimes = ReturnType<typeof attachOutputTimes>;

/** How the time column words a row's time: the time of day, or how long after the command above it started. */
export type OutputTimeFormat = "clock" | "sinceCommand";

/** What `sinceCommand` counts from: commands by their prompt's normal-buffer line, oldest first (`CommandMarks.commands()`). */
export interface CommandStart {
  readonly line: number;
  /** Epoch ms. */
  readonly startedAt: number;
}

/** Where `sinceCommand` reads command starts, and hears of new ones (`CommandMarks` is one). */
export interface CommandStartSource {
  commands(): readonly CommandStart[];
  subscribe(listener: () => void): () => void;
}

/**
 * The core stamps a chunk before the app hears that the command in it started, so output this
 * much before a command's start still counts from it.
 */
const startSlackMs = 250;

const pad = (value: number) => String(value).padStart(2, "0");

function clockLabel(time: number): string {
  const date = new Date(time);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function elapsedLabel(ms: number): string {
  if (ms < 60_000) return `+${(Math.floor(ms / 100) / 10).toFixed(1)}s`;
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return hours > 0 ? `+${hours}:${pad(minutes)}:${pad(seconds % 60)}` : `+${minutes}:${pad(seconds % 60)}`;
}

/**
 * The time column's text for normal-buffer row `line`, which started at `time`. `sinceCommand`
 * counts from the newest command at or above the row that started before its output arrived (so
 * a prompt counts from the command before it), and words rows with no such command as `clock`.
 */
export function outputTimeLabel(time: number, line: number, format: OutputTimeFormat, commands: readonly CommandStart[]): string {
  if (format === "sinceCommand") {
    for (let index = commands.length - 1; index >= 0; index--) {
      const command = commands[index]!;
      if (command.line <= line && command.startedAt <= time + startSlackMs) {
        return elapsedLabel(Math.max(0, time - command.startedAt));
      }
    }
  }
  return clockLabel(time);
}
