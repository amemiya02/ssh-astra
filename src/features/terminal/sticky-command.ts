import type { Terminal } from "@xterm/xterm";
import type { CommandMark, CommandMarks } from "./command-marks";

/** The pinned command line takes at most this many rows... */
const maxRows = 5;
/** ...and at most this share of the Terminal's rows. */
const maxShare = 0.4;

const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** The program a command line runs: its first word past `NAME=value` assignments, without a directory. */
export function commandName(commandLine: string | null): string | undefined {
  const words = commandLine?.trim().split(/\s+/) ?? [];
  const word = words.find((candidate) => !assignment.test(candidate));
  return word ? word.slice(word.lastIndexOf("/") + 1) || undefined : undefined;
}

interface Options {
  enabled: boolean;
  /** Command names (`commandName`) never pinned. */
  excluded: readonly string[];
}

interface Pinned {
  mark: CommandMark;
  rows: string[];
}

function findLast<T>(items: readonly T[], matches: (item: T) => boolean): T | undefined {
  for (let i = items.length - 1; i >= 0; i--) if (matches(items[i]!)) return items[i];
}

const sameRows = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((row, i) => row === b[i]);

/**
 * Pins the prompt and command line of the command whose output fills the
 * Terminal's top row once that prompt has scrolled out of view. Nothing is
 * pinned in the alternate buffer. `onClick` reports a click on the pinned rows.
 */
export function attachStickyCommand(
  xterm: Terminal,
  marks: CommandMarks,
  options: Options & {
    label: string;
    onClick?(mark: CommandMark): void;
    /** Where the pinned rows go; the Terminal's screen element by default. */
    parent?: HTMLElement;
  },
) {
  let { enabled, excluded } = options;
  let pinned: Pinned | undefined;
  let frame: number | undefined;

  const element = document.createElement("div");
  element.className = "terminal-sticky-command";
  element.hidden = true;
  element.title = options.label;
  element.setAttribute("aria-hidden", "true");
  // Keep a press on the pinned rows from starting a selection in the rows under them.
  element.addEventListener("mousedown", (event) => event.stopPropagation());
  element.addEventListener("click", (event) => {
    event.stopPropagation();
    if (pinned) options.onClick?.(pinned.mark);
  });

  const pick = (): Pinned | undefined => {
    if (!enabled || xterm.buffer.active.type !== "normal") return;
    const top = xterm.buffer.normal.viewportY;
    const mark = findLast(marks.commands(), (candidate) => candidate.line < top);
    const span = mark && marks.span(mark);
    if (!mark || !span) return;
    const name = commandName(mark.commandLine);
    if (name !== undefined && excluded.includes(name)) return;
    const limit = Math.min(maxRows, Math.floor(xterm.rows * maxShare));
    const header = (span.output.column > 0 ? span.output.line + 1 : span.output.line) - span.prompt;
    const count = Math.min(Math.max(header, 1), limit);
    const lastOutput = !span.end ? Infinity : span.end.column > 0 ? span.end.line : span.end.line - 1;
    // Pinned rows cover only this command's own output, never the prompt after it.
    if (count < 1 || top + count - 1 > lastOutput) return;
    const buffer = xterm.buffer.normal;
    const rows = Array.from({ length: count }, (_, i) => buffer.getLine(span.prompt + i)?.translateToString(true) ?? "");
    return { mark, rows };
  };

  const style = () => {
    const screen = xterm.element?.querySelector<HTMLElement>(".xterm-screen");
    const parent = options.parent ?? screen;
    if (parent && element.parentElement !== parent) parent.append(element);
    const rowHeight = screen ? parseFloat(screen.style.height) / xterm.rows : NaN;
    const { fontFamily, fontSize, fontWeight, letterSpacing, theme } = xterm.options;
    Object.assign(element.style, {
      fontFamily: fontFamily ?? "",
      fontSize: fontSize ? `${fontSize}px` : "",
      fontWeight: fontWeight === undefined ? "" : String(fontWeight),
      letterSpacing: letterSpacing ? `${letterSpacing}px` : "",
      lineHeight: Number.isFinite(rowHeight) && rowHeight > 0 ? `${rowHeight}px` : "",
      backgroundColor: theme?.background ?? "",
      color: theme?.foreground ?? "",
    });
  };

  const render = () => {
    frame = undefined;
    const next = pick();
    if (next) style();
    if (next?.mark === pinned?.mark && sameRows(next?.rows ?? [], pinned?.rows ?? [])) return;
    pinned = next;
    element.hidden = !next;
    element.replaceChildren(...(next?.rows ?? []).map((text) => {
      const row = document.createElement("div");
      row.className = "terminal-sticky-command-row";
      row.textContent = text;
      return row;
    }));
  };

  // Scrolling during a burst of output asks many times a frame; look once.
  const schedule = () => {
    if (frame === undefined) frame = requestAnimationFrame(render);
  };

  const subscriptions = [
    xterm.onScroll(schedule),
    xterm.onResize(schedule),
    xterm.buffer.onBufferChange(schedule),
    // A new font or colour scheme redraws the Terminal; restyle what is pinned.
    xterm.onRender(() => { if (pinned) schedule(); }),
  ];
  const unsubscribe = marks.subscribe(schedule);
  schedule();

  return {
    update(next: Options) {
      ({ enabled, excluded } = next);
      schedule();
    },
    dispose() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      unsubscribe();
      subscriptions.forEach((subscription) => subscription.dispose());
      element.remove();
    },
  };
}

export type StickyCommand = ReturnType<typeof attachStickyCommand>;
