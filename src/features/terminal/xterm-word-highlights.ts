import type { IBuffer, IMarker, Terminal } from "@xterm/xterm";
import { createFrameScheduler, disposeAll, registerRowMarker } from "./xterm-helpers";

const wordCharacter = /[\p{L}\p{N}_]/u;
const maxWordLength = 100;
/** Enough for a screen full of one word; more would only cost time. */
const maxHighlights = 200;
/** Selection changes on every mouse move while dragging; mark once it settles. */
const settleMs = 150;

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff;

function codePointAtStart(text: string, index: number): string | undefined {
  if (index < 0 || index >= text.length) return undefined;
  const cp = text.codePointAt(index);
  return cp === undefined ? undefined : String.fromCodePoint(cp);
}

function codePointBefore(text: string, index: number): string | undefined {
  if (index <= 0 || index > text.length) return undefined;
  const prev = index - 1;
  if (prev > 0 && isLowSurrogate(text.charCodeAt(prev)) && isHighSurrogate(text.charCodeAt(prev - 1))) {
    return text.slice(prev - 1, index);
  }
  return text[prev];
}

/** The word to mark for a selection: one line, no spaces, with a letter or digit; else undefined. */
export function selectedWord(selection: string): string | undefined {
  if (selection.length < 2 || selection.length > maxWordLength || /[\s\p{Cc}]/u.test(selection)) return undefined;
  if ([...selection].length < 2) return undefined;
  return /[\p{L}\p{N}]/u.test(selection) ? selection : undefined;
}

/** Where `word` occurs in `text` as a whole word, by code unit index. */
export function wordOccurrences(text: string, word: string): number[] {
  const found: number[] = [];
  const first = codePointAtStart(word, 0);
  const last = codePointBefore(word, word.length);
  const startsWithWord = first !== undefined && wordCharacter.test(first);
  const endsWithWord = last !== undefined && wordCharacter.test(last);
  for (let index = text.indexOf(word); index !== -1; index = text.indexOf(word, index + 1)) {
    const before = codePointBefore(text, index);
    const after = codePointAtStart(text, index + word.length);
    if (startsWithWord && before !== undefined && wordCharacter.test(before)) continue;
    if (endsWithWord && after !== undefined && wordCharacter.test(after)) continue;
    found.push(index);
  }
  return found;
}

/** A row's text and the column of each of its code units (wide glyphs take two columns). */
export function rowText(buffer: IBuffer, row: number, cols: number) {
  const line = buffer.getLine(row);
  const columns: number[] = [];
  const widths: number[] = [];
  let text = "";
  if (!line) return { text, columns, widths };
  const cell = buffer.getNullCell();
  for (let col = 0; col < cols;) {
    if (!line.getCell(col, cell)) break;
    const width = cell.getWidth() || 1;
    const chars = cell.getChars() || " ";
    widths[col] = width;
    text += chars;
    for (let i = 0; i < chars.length; i++) columns.push(col);
    col += width;
  }
  return { text, columns, widths };
}

/**
 * When the selection is a single word, faintly marks its other whole-word,
 * same-case copies on the screen (`.terminal-word-highlight`). Only the visible
 * rows are scanned, again as the screen scrolls or changes. `suspended` holds it
 * off, e.g. while find selects its matches.
 */
export function attachWordHighlights(xterm: Terminal, { suspended }: { suspended(): boolean }) {
  let word: string | undefined;
  let markers: IMarker[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clear = () => {
    disposeAll(markers);
    markers = [];
  };

  const paint = () => {
    clear();
    const buffer = xterm.buffer.active;
    if (!word || buffer.type !== "normal") return;
    const selected = xterm.getSelectionPosition();
    const top = buffer.viewportY;
    const bottom = Math.min(buffer.length, top + xterm.rows);
    for (let row = top; row < bottom && markers.length < maxHighlights; row++) {
      const { text, columns, widths } = rowText(buffer, row, xterm.cols);
      const found = wordOccurrences(text, word);
      if (!found.length) continue;
      let marker: IMarker | undefined;
      for (const index of found) {
        const x = columns[index];
        const last = columns[index + word.length - 1];
        if (x === undefined || last === undefined) continue;
        // The selection itself shows as selected.
        if (selected && selected.start.y === row && selected.start.x === x) continue;
        marker ??= registerRowMarker(xterm, row, buffer);
        if (!marker) break;
        const decoration = xterm.registerDecoration({ marker, x, width: last + widths[last]! - x });
        decoration?.onRender((element) => {
          element.classList.add("terminal-word-highlight");
          element.setAttribute("aria-hidden", "true");
        });
      }
      if (marker) markers.push(marker);
    }
  };

  const frames = createFrameScheduler(paint);
  const schedule = () => {
    if (word) frames.schedule();
  };

  const onSelection = xterm.onSelectionChange(() => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const next = xterm.hasSelection() && !suspended() ? selectedWord(xterm.getSelection()) : undefined;
      word = next;
      if (word) schedule();
      else clear();
    }, settleMs);
  });
  const subscriptions = [onSelection, xterm.onScroll(schedule), xterm.onWriteParsed(schedule), xterm.onResize(schedule)];

  return {
    dispose() {
      disposeAll(subscriptions);
      clearTimeout(timer);
      frames.cancel();
      word = undefined;
      clear();
    },
  };
}
