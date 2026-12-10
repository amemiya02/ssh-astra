import { findPathLinks } from "./path-links";
import { findIpAddresses } from "./terminal-addresses";

/**
 * Screen select: the text worth copying in a Terminal's visible rows (URLs,
 * paths, IP addresses, hashes, UUIDs, numbers, the user's own pattern), each
 * given a one- or two-letter label. Pure: `xterm-screen-select.ts` reads the
 * rows and shows the labels.
 */
export type ScreenSelectKind = "url" | "path" | "ip" | "hash" | "uuid" | "number";
export const screenSelectKinds: readonly ScreenSelectKind[] = ["url", "path", "ip", "hash", "uuid", "number"];
/** Numbers are everywhere in output, so they are off unless chosen. */
export const defaultScreenSelectKinds: readonly ScreenSelectKind[] = ["url", "path", "ip", "hash", "uuid"];

/** What to look for: the built-in kinds chosen, and a regular expression of the user's ("" for none). */
export interface ScreenSelectPatterns {
  kinds: readonly ScreenSelectKind[];
  pattern: string;
}

/** One visible row: its text, the cell column of each UTF-16 unit plus the row's end, and whether it continues the row above. */
export interface ScreenRow {
  text: string;
  /** `text.length + 1` entries: a wide glyph takes two cells, so columns are not text offsets. */
  columns: readonly number[];
  wrapped: boolean;
}

export interface ScreenCell {
  /** Index into the rows given. */
  row: number;
  column: number;
}

export interface ScreenMatch {
  kind: ScreenSelectKind | "custom";
  text: string;
  start: ScreenCell;
  /** The cell after the last one, on the row of the last character. */
  end: ScreenCell;
}

export interface ScreenHint {
  label: string;
  text: string;
  /** Every place the text shows; they share the label. */
  matches: readonly ScreenMatch[];
}

const maxPatternLength = 500;

/** A pattern the user may save: it compiles and cannot match empty text, else "". */
export function normalizeScreenSelectPattern(raw: unknown): string {
  if (typeof raw !== "string" || !raw || raw.length > maxPatternLength) return "";
  try {
    return new RegExp(raw, "u").test("") ? "" : raw;
  } catch {
    return "";
  }
}

/** Trailing punctuation that ends a sentence around a URL rather than belonging to it (O(L) single pass). */
function trimUrl(url: string): string {
  let openParen = 0;
  let closeParen = 0;
  let openBracket = 0;
  let closeBracket = 0;
  for (let i = 0; i < url.length; i++) {
    const c = url.charCodeAt(i);
    if (c === 40) openParen++;
    else if (c === 41) closeParen++;
    else if (c === 91) openBracket++;
    else if (c === 93) closeBracket++;
  }
  let end = url.length;
  while (end > 0) {
    const c = url.charCodeAt(end - 1);
    if (c === 46 || c === 44 || c === 59 || c === 58 || c === 33 || c === 63 || c === 39 || c === 34) {
      end--;
    } else if (c === 41 && openParen < closeParen) {
      closeParen--;
      end--;
    } else if (c === 93 && openBracket < closeBracket) {
      closeBracket--;
      end--;
    } else {
      break;
    }
  }
  return end === url.length ? url : url.slice(0, end);
}

interface Found { kind: ScreenMatch["kind"]; start: number; end: number }

const regexFinder = (kind: ScreenMatch["kind"], pattern: RegExp, trim?: (text: string) => string) =>
  (text: string): Found[] => {
    const out: Found[] = [];
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const written = trim ? trim(match[0]) : match[0];
      if (written) out.push({ kind, start: match.index, end: match.index + written.length });
      if (match[0].length === 0) pattern.lastIndex++;
    }
    return out;
  };

const finders: Record<ScreenSelectKind, (text: string) => Found[]> = {
  url: regexFinder("url", /\b(?:https?|ftp|file|sftp|ssh):\/\/[^\s<>"'`]+/giu, trimUrl),
  path: (text) => findPathLinks(text).map(({ start, end }) => ({ kind: "path", start, end })),
  ip: (text) => findIpAddresses(text).map(({ start, end }) => ({ kind: "ip", start, end })),
  // A git hash or other hex digest: lower case, with a letter and a digit, so words and plain numbers stay out.
  hash: regexFinder("hash", /(?<![\w-])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}(?![\w-])/gu),
  uuid: regexFinder("uuid", /(?<![\w-])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![\w-])/giu),
  // Three digits or more, with an optional fraction.
  number: regexFinder("number", /(?<![\w.])\d{3,}(?:\.\d+)?(?![\w.])/gu),
};

/** Visible rows joined into logical lines (a wrapped row continues the one above), with a way back to cells. */
function logicalLines(rows: readonly ScreenRow[]) {
  const lines: { text: string; cells: ScreenCell[] }[] = [];
  rows.forEach((row, index) => {
    const line = row.wrapped ? lines.at(-1) : undefined;
    const target = line ?? { text: "", cells: [] };
    if (!line) lines.push(target);
    // Drop the previous row's end entry; this row continues from there.
    if (line) target.cells.pop();
    target.text += row.text;
    for (let offset = 0; offset <= row.text.length; offset++) {
      target.cells.push({ row: index, column: row.columns[offset] ?? offset });
    }
  });
  return lines;
}

const kindRank: Record<ScreenMatch["kind"], number> = {
  custom: 0,
  url: 1,
  uuid: 2,
  ip: 3,
  path: 4,
  hash: 5,
  number: 6,
};

/**
 * Every match on the screen, in reading order. Where two overlap the longer
 * one wins (a URL over the path inside it), and a tie goes by `kindOrder`.
 */
export function findScreenMatches(rows: readonly ScreenRow[], patterns: ScreenSelectPatterns): ScreenMatch[] {
  const custom = normalizeScreenSelectPattern(patterns.pattern);
  const search = [
    ...screenSelectKinds.filter((kind) => patterns.kinds.includes(kind)).map((kind) => finders[kind]),
    ...(custom ? [regexFinder("custom", new RegExp(custom, "gu"))] : []),
  ];
  const matches: ScreenMatch[] = [];
  for (const { text, cells } of logicalLines(rows)) {
    const found: Found[] = [];
    for (let s = 0; s < search.length; s++) {
      const items = search[s]!(text);
      for (let j = 0; j < items.length; j++) {
        const item = items[j]!;
        if (item.end > item.start) found.push(item);
      }
    }
    if (found.length === 0) continue;
    found.sort(
      (a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start) || kindRank[a.kind] - kindRank[b.kind],
    );
    // Linear sweep-line over start-sorted intervals: `kept` stays sorted and non-overlapping.
    const kept: Found[] = [];
    for (let i = 0; i < found.length; i++) {
      const candidate = found[i]!;
      const last = kept.at(-1);
      if (!last || candidate.start >= last.end) {
        kept.push(candidate);
      } else if (candidate.end - candidate.start > last.end - last.start) {
        // Replace `last` only if it does not also overlap the interval before `last`.
        const prev = kept.length >= 2 ? kept[kept.length - 2] : undefined;
        if (!prev || candidate.start >= prev.end) kept[kept.length - 1] = candidate;
      }
    }
    for (let i = 0; i < kept.length; i++) {
      const { kind, start, end } = kept[i]!;
      const written = text.slice(start, end);
      if (!written.trim()) continue;
      matches.push({ kind, text: written, start: cells[start]!, end: cells[end]! });
    }
  }
  return matches;
}

/** Home row first, then the rows above and below. */
const alphabet = "asdfghjklqwertyuiopzxcvbnm";

/**
 * `count` labels of one or two letters (at most 26 × 26), none the start of
 * another: one letter each while they suffice; otherwise the last letters
 * start two-letter labels and the rest stay single.
 */
export function hintLabels(count: number): string[] {
  const size = alphabet.length;
  const wanted = Math.max(0, Math.min(count, size * size));
  if (wanted <= size) return [...alphabet.slice(0, wanted)];
  const prefixes = Math.ceil((wanted - size) / (size - 1));
  const labels = [...alphabet.slice(0, size - prefixes)];
  for (const prefix of alphabet.slice(size - prefixes)) {
    for (const letter of alphabet) labels.push(prefix + letter);
  }
  return labels.slice(0, wanted);
}

/**
 * One hint per distinct text: the text nearest the bottom of the screen (where
 * the newest output is) gets the first, shortest label. Texts past what two
 * letters can label, the topmost, get none.
 */
export function screenHints(matches: readonly ScreenMatch[]): ScreenHint[] {
  // Reverse iteration visits each text's last occurrence first; Map insertion order yields bottom-up order in O(M).
  const byText = new Map<string, ScreenMatch[]>();
  for (let i = matches.length - 1; i >= 0; i--) {
    const match = matches[i]!;
    let list = byText.get(match.text);
    if (!list) byText.set(match.text, (list = []));
    list.push(match);
  }
  const labels = hintLabels(byText.size);
  const hints = new Array<ScreenHint>(labels.length);
  let index = 0;
  for (const [text, list] of byText) {
    if (index >= labels.length) break;
    list.reverse();
    hints[index] = { label: labels[index]!, text, matches: list };
    index++;
  }
  return hints;
}

/**
 * A letter typed after `typed` (as typed, in its case): the hint it completes, and whether to paste
 * as well as copy (an upper-case letter anywhere in the label); or the letters typed so far when a
 * label continues; or null when no label does, so the key is ignored.
 */
export function pressHintKey(
  hints: readonly ScreenHint[], typed: string, key: string,
): { chosen: ScreenHint; paste: boolean } | { typed: string } | null {
  if (!/^\p{L}$/u.test(key)) return null;
  const next = typed + key;
  const lower = next.toLowerCase();
  const chosen = hints.find(({ label }) => label === lower);
  if (chosen) return { chosen, paste: next !== lower };
  return hints.some(({ label }) => label.startsWith(lower)) ? { typed: next } : null;
}
