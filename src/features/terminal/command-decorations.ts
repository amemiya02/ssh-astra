import type { IDecoration, Terminal } from "@xterm/xterm";
import type { CommandMarkColors, CommandMarkState } from "@/theme/terminal-themes";
import type { CommandMark, CommandMarks } from "./command-marks";

export type { CommandMarkColors, CommandMarkState } from "@/theme/terminal-themes";

/** Running until it ends; an end without an exit code means its shell went away. */
export function commandMarkState(mark: CommandMark): CommandMarkState {
  if (mark.endedAt === undefined) return "running";
  if (mark.exitCode === undefined) return "interrupted";
  return mark.exitCode === 0 ? "success" : "failure";
}

/** A Command mark's state as a dot's fill, in tokens (the Command outline and the palette's `@` list). */
export const commandMarkDot: Record<CommandMarkState, string> = {
  running: "bg-primary",
  success: "bg-success",
  failure: "bg-destructive",
  interrupted: "bg-muted-foreground",
};

/** `420 ms`, `1.5 s`, `3 min 4 s`, `2 h 5 min`. */
export function formatCommandDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(Math.floor(ms / 100) / 10).toFixed(1)} s`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
}

interface Options {
  colors: CommandMarkColors;
  enabled: boolean;
}

/** How long a command revealed from the Command outline stays highlighted. */
const defaultHighlightMs = 1200;

/** xterm's default scrollbar width, so turning the ruler on leaves the columns as they were. */
const rulerWidth = 14;

/**
 * Turns on the scrollbar's overview ruler, which draws under the scrollbar. Command marks
 * tick its left lane, find matches (`SearchAddon`) its centre; neither turns it off.
 */
export function ensureOverviewRuler(xterm: Terminal) {
  if (!xterm.options.overviewRuler?.width) xterm.options.overviewRuler = { width: rulerWidth };
}

/**
 * Draws each Command mark as a bar left of its prompt line and a tick in the
 * scrollbar's overview ruler, coloured by its state. `onHover` reports the
 * command under the pointer, and `undefined` once it leaves; `onClick` reports
 * a click on a mark.
 */
export function attachCommandDecorations(
  xterm: Terminal,
  marks: CommandMarks,
  options: Options & {
    onHover?(mark: CommandMark | undefined, element?: HTMLElement): void;
    onClick?(mark: CommandMark, element: HTMLElement): void;
    highlightMs?: number;
  },
) {
  let { colors, enabled } = options;
  const shown = new Map<CommandMark, { decoration: IDecoration; state: CommandMarkState }>();
  let hovered: CommandMark | undefined;
  let highlight: { decoration: IDecoration; timer: ReturnType<typeof setTimeout> } | undefined;

  const clearHighlight = () => {
    if (!highlight) return;
    clearTimeout(highlight.timer);
    highlight.decoration.dispose();
    highlight = undefined;
  };

  const leave = (view: CommandMark) => {
    if (hovered !== view) return;
    hovered = undefined;
    options.onHover?.(undefined);
  };

  const remove = (view: CommandMark) => {
    shown.get(view)?.decoration.dispose();
    shown.delete(view);
    leave(view);
  };

  const show = (view: CommandMark, state: CommandMarkState) => {
    const marker = marks.marker(view);
    if (!marker || marker.isDisposed) return;
    // The ruler comes on with the first mark.
    ensureOverviewRuler(xterm);
    const decoration = xterm.registerDecoration({
      marker,
      layer: "top",
      overviewRulerOptions: { color: colors[state], position: "left" },
    });
    if (!decoration) return;
    const color = colors[state];
    let styled: HTMLElement | undefined;
    decoration.onRender((element) => {
      if (styled === element) return;
      styled = element;
      element.classList.add("terminal-command-mark");
      element.dataset.state = state;
      element.style.setProperty("--command-mark-color", color);
      element.setAttribute("aria-hidden", "true");
      element.addEventListener("mouseenter", () => {
        hovered = view;
        options.onHover?.(view, element);
      });
      element.addEventListener("mouseleave", () => leave(view));
      // Keep a press on the mark from starting a selection in the line beside it.
      element.addEventListener("mousedown", (event) => event.stopPropagation());
      element.addEventListener("click", (event) => {
        event.stopPropagation();
        options.onClick?.(view, element);
      });
    });
    decoration.onDispose(() => {
      if (shown.get(view)?.decoration === decoration) shown.delete(view);
      leave(view);
    });
    shown.set(view, { decoration, state });
  };

  const sync = () => {
    const views = enabled ? marks.commands() : [];
    const current = new Set(views);
    for (const view of [...shown.keys()]) if (!current.has(view)) remove(view);
    for (const view of views) {
      const state = commandMarkState(view);
      if (shown.get(view)?.state === state) continue;
      remove(view);
      show(view, state);
    }
  };

  const unsubscribe = marks.subscribe(sync);
  // The tooltip would point at where the mark used to be.
  const onScroll = xterm.onScroll(() => { if (hovered) leave(hovered); });
  sync();

  return {
    /** Scrolls to a command and highlights its prompt and command line for a moment; false if it cannot be shown. */
    reveal(view: CommandMark): boolean {
      const shownAt = marks.reveal(view);
      if (!shownAt) return false;
      clearHighlight();
      const decoration = xterm.registerDecoration({ marker: shownAt.marker, width: xterm.cols, height: shownAt.rows });
      if (!decoration) return true;
      decoration.onRender((element) => {
        element.classList.add("terminal-command-highlight");
        element.setAttribute("aria-hidden", "true");
      });
      const timer = setTimeout(() => {
        if (highlight?.decoration === decoration) clearHighlight();
      }, options.highlightMs ?? defaultHighlightMs);
      highlight = { decoration, timer };
      return true;
    },
    update(next: Options) {
      if (next.colors !== colors) [...shown.keys()].forEach(remove);
      ({ colors, enabled } = next);
      sync();
    },
    dispose() {
      clearHighlight();
      unsubscribe();
      onScroll.dispose();
      [...shown.keys()].forEach(remove);
    },
  };
}

export type CommandDecorations = ReturnType<typeof attachCommandDecorations>;
