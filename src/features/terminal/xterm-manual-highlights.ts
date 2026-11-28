import type { IMarker, Terminal } from "@xterm/xterm";
import type { AnsiHue } from "@/theme/monogram-ink";
import type { ManualHighlightColors } from "@/theme/terminal-themes";
import { rowText } from "./xterm-word-highlights";

export interface ManualHighlight {
  text: string;
  hue: AnsiHue;
}

/** The colours highlights take in turn, a highlighter's yellow first; one highlight per colour. */
const highlightHues: readonly AnsiHue[] = ["yellow", "cyan", "magenta", "green", "blue", "red"];
const maxTextLength = 200;
/** Enough for a screen full of highlights; more would only cost time. */
const maxDecorations = 400;

/** The text to highlight for a selection: one line that is not blank, of at most 200 characters; else undefined. */
export function highlightableSelection(selection: string): string | undefined {
  if (!selection.trim() || /[\r\n]/.test(selection) || selection.length > maxTextLength) return undefined;
  return selection;
}

/** Where `needle` occurs in `text`, exactly and without overlapping, by code unit index. */
export function textOccurrences(text: string, needle: string): number[] {
  const found: number[] = [];
  if (!needle) return found;
  for (let index = text.indexOf(needle); index !== -1; index = text.indexOf(needle, index + needle.length)) {
    found.push(index);
  }
  return found;
}

/**
 * Manual highlights: every exact copy of a highlighted text on the screen takes the
 * highlight's colour (`manualHighlightColors` of the Terminal's palette) until cleared.
 * They live with the Terminal and are never saved. Only the visible rows are scanned,
 * again as the screen scrolls or changes.
 */
export function attachManualHighlights(xterm: Terminal, initialColors: ManualHighlightColors) {
  let colors = initialColors;
  let highlights: ManualHighlight[] = [];
  let markers: IMarker[] = [];
  let frame: number | undefined;

  const unpaint = () => {
    for (const marker of markers) marker.dispose();
    markers = [];
  };

  const paint = () => {
    frame = undefined;
    unpaint();
    const buffer = xterm.buffer.active;
    if (!highlights.length || buffer.type !== "normal") return;
    const top = buffer.viewportY;
    const bottom = Math.min(buffer.length, top + xterm.rows);
    let decorations = 0;
    for (let row = top; row < bottom && decorations < maxDecorations; row++) {
      const { text, columns, widths } = rowText(buffer, row, xterm.cols);
      let marker: IMarker | undefined;
      for (const { text: needle, hue } of highlights) {
        for (const index of textOccurrences(text, needle)) {
          const x = columns[index];
          const last = columns[index + needle.length - 1];
          if (x === undefined || last === undefined) continue;
          marker ??= xterm.registerMarker(row - buffer.baseY - buffer.cursorY);
          if (!marker) break;
          const { background, foreground } = colors[hue];
          // The top layer wins over keyword highlights, and its colours over the selection's.
          const decoration = xterm.registerDecoration({
            marker, x, width: last + widths[last]! - x, backgroundColor: background, foregroundColor: foreground, layer: "top",
          });
          decoration?.onRender((element) => {
            element.classList.add("terminal-manual-highlight");
            element.setAttribute("aria-hidden", "true");
          });
          decorations++;
        }
      }
      if (marker) markers.push(marker);
    }
  };

  const schedule = () => {
    if (highlights.length && frame === undefined) frame = requestAnimationFrame(paint);
  };

  const subscriptions = [xterm.onScroll(schedule), xterm.onWriteParsed(schedule), xterm.onResize(schedule)];

  return {
    /** Highlights every copy of `text` in the next free colour (the oldest highlight's once all are taken). */
    add(text: string) {
      if (!text || highlights.some((highlight) => highlight.text === text)) return;
      const free = highlightHues.find((hue) => !highlights.some((highlight) => highlight.hue === hue));
      const kept = free ? highlights : highlights.slice(1);
      highlights = [...kept, { text, hue: free ?? highlights[0]!.hue }];
      schedule();
    },
    clear() {
      highlights = [];
      unpaint();
    },
    list: (): readonly ManualHighlight[] => highlights,
    setColors(next: ManualHighlightColors) {
      colors = next;
      schedule();
    },
    dispose() {
      subscriptions.forEach((subscription) => subscription.dispose());
      if (frame !== undefined) cancelAnimationFrame(frame);
      highlights = [];
      unpaint();
    },
  };
}
