/**
 * Line comparison of two texts for the file comparison view: pure, no DOM. The texts come from
 * files on a Host, so they are treated as untrusted data and only ever shown as text.
 */

/** One line of the comparison. Line numbers count from 1 in each file. */
export type DiffLine =
  | { kind: "same"; left: number; right: number; text: string }
  | { kind: "removed"; left: number; text: string }
  | { kind: "added"; right: number; text: string };

/** How a file breaks its lines: `none` when it has no line break at all. */
export type LineEndings = "lf" | "crlf" | "mixed" | "none";

export interface TextComparison {
  /** Every line of both files in order; empty when the texts are identical. */
  lines: DiffLine[];
  added: number;
  removed: number;
  /** The two texts are exactly the same. */
  identical: boolean;
  /**
   * The comparison ran out of `budget`, so some changed parts are shown as a whole block removed
   * and a whole block added. Still a correct comparison, just not the shortest one.
   */
  approximate: boolean;
  lineEndings: { left: LineEndings; right: LineEndings };
  /** Whether each file ends with a line break. */
  finalNewline: { left: boolean; right: boolean };
}

/**
 * Steps of work the comparison may take before it settles for whole blocks: well under a second
 * however far apart two 10 MiB files are.
 */
export const diffBudget = 20_000_000;

interface SplitText {
  lines: string[];
  lineEndings: LineEndings;
  finalNewline: boolean;
}

/** The text's lines without their line breaks (a `\r` before `\n` is part of the break). */
export function splitLines(text: string): SplitText {
  if (text === "") return { lines: [], lineEndings: "none", finalNewline: false };
  const lines = text.split("\n");
  const finalNewline = lines.at(-1) === "";
  if (finalNewline) lines.pop();
  let crlf = 0;
  const breaks = finalNewline ? lines.length : lines.length - 1;
  for (let i = 0; i < breaks; i++) {
    if (lines[i]!.endsWith("\r")) {
      crlf++;
      lines[i] = lines[i]!.slice(0, -1);
    }
  }
  const lineEndings = breaks === 0 ? "none" : crlf === 0 ? "lf" : crlf === breaks ? "crlf" : "mixed";
  return { lines, lineEndings, finalNewline };
}

/** Compares `left` with `right` line by line. */
export function compareTexts(left: string, right: string, budget = diffBudget): TextComparison {
  const a = splitLines(left);
  const b = splitLines(right);
  const lineEndings = { left: a.lineEndings, right: b.lineEndings };
  const finalNewline = { left: a.finalNewline, right: b.finalNewline };
  if (left === right) {
    return { lines: [], added: 0, removed: 0, identical: true, approximate: false, lineEndings, finalNewline };
  }
  const ids = new Map<string, number>();
  const intern = (line: string) => {
    let id = ids.get(line);
    if (id === undefined) ids.set(line, id = ids.size);
    return id;
  };
  const { ops, approximate } = diffSequences(Int32Array.from(a.lines, intern), Int32Array.from(b.lines, intern), budget);
  const lines: DiffLine[] = [];
  let x = 0;
  let y = 0;
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op === Op.Same) {
      lines.push({ kind: "same", left: x + 1, right: y + 1, text: b.lines[y]! });
      x++;
      y++;
    } else if (op === Op.Removed) {
      lines.push({ kind: "removed", left: x + 1, text: a.lines[x]! });
      x++;
      removed++;
    } else {
      lines.push({ kind: "added", right: y + 1, text: b.lines[y]! });
      y++;
      added++;
    }
  }
  return { lines, added, removed, identical: false, approximate, lineEndings, finalNewline };
}

/** Edit script steps. */
const Op = { Same: 0, Removed: 1, Added: 2 } as const;
type Op = (typeof Op)[keyof typeof Op];

/**
 * The shortest edit script from `a` to `b` (Myers' O(ND) difference algorithm in linear space:
 * the middle snake, then each half), taking common prefixes and suffixes first. Once `budget`
 * steps are spent, each part left is a whole removal plus a whole insertion.
 */
function diffSequences(a: Int32Array, b: Int32Array, budget: number): { ops: Op[]; approximate: boolean } {
  const ops: Op[] = [];
  let work = 0;
  let approximate = false;
  const max = a.length + b.length + 2;
  const forward = new Int32Array(2 * max + 1);
  const reverse = new Int32Array(2 * max + 1);
  const push = (op: Op, count: number) => {
    for (let i = 0; i < count; i++) ops.push(op);
  };

  /** A snake (start x, y to end u, v) on a shortest path through the box, or `null` past the budget. */
  const middleSnake = (aLo: number, aHi: number, bLo: number, bHi: number) => {
    const n = aHi - aLo;
    const m = bHi - bLo;
    const delta = n - m;
    const odd = (delta & 1) !== 0;
    const half = Math.ceil((n + m) / 2);
    forward[max + 1] = 0;
    reverse[max + 1] = 0;
    for (let d = 0; d <= half; d++) {
      for (let k = -d; k <= d; k += 2) {
        let x = k === -d || (k !== d && forward[max + k - 1]! < forward[max + k + 1]!)
          ? forward[max + k + 1]!
          : forward[max + k - 1]! + 1;
        let y = x - k;
        const x0 = x;
        const y0 = y;
        while (x < n && y < m && a[aLo + x] === b[bLo + y]) {
          x++;
          y++;
        }
        work += x - x0 + 1;
        forward[max + k] = x;
        const kr = delta - k;
        if (odd && kr >= -(d - 1) && kr <= d - 1 && x + reverse[max + kr]! >= n) {
          return { x: aLo + x0, y: bLo + y0, u: aLo + x, v: bLo + y };
        }
      }
      for (let kr = -d; kr <= d; kr += 2) {
        let xr = kr === -d || (kr !== d && reverse[max + kr - 1]! < reverse[max + kr + 1]!)
          ? reverse[max + kr + 1]!
          : reverse[max + kr - 1]! + 1;
        let yr = xr - kr;
        const xr0 = xr;
        const yr0 = yr;
        while (xr < n && yr < m && a[aHi - 1 - xr] === b[bHi - 1 - yr]) {
          xr++;
          yr++;
        }
        work += xr - xr0 + 1;
        reverse[max + kr] = xr;
        const k = delta - kr;
        if (!odd && k >= -d && k <= d && xr + forward[max + k]! >= n) {
          return { x: aHi - xr, y: bHi - yr, u: aHi - xr0, v: bHi - yr0 };
        }
      }
      if (work > budget) return null;
    }
    return null;
  };

  const run = (aLo: number, aHi: number, bLo: number, bHi: number) => {
    let prefix = 0;
    while (aLo + prefix < aHi && bLo + prefix < bHi && a[aLo + prefix] === b[bLo + prefix]) prefix++;
    push(Op.Same, prefix);
    aLo += prefix;
    bLo += prefix;
    let suffix = 0;
    while (aHi - suffix > aLo && bHi - suffix > bLo && a[aHi - suffix - 1] === b[bHi - suffix - 1]) suffix++;
    aHi -= suffix;
    bHi -= suffix;
    if (aLo === aHi) push(Op.Added, bHi - bLo);
    else if (bLo === bHi) push(Op.Removed, aHi - aLo);
    else {
      const snake = work > budget ? null : middleSnake(aLo, aHi, bLo, bHi);
      // Both halves must be smaller, or the recursion would not end.
      const progress = snake && (snake.x > aLo || snake.y > bLo) && (snake.u < aHi || snake.v < bHi);
      if (!snake || !progress) {
        approximate = true;
        push(Op.Removed, aHi - aLo);
        push(Op.Added, bHi - bLo);
      } else {
        run(aLo, snake.x, bLo, snake.y);
        push(Op.Same, snake.u - snake.x);
        run(snake.u, aHi, snake.v, bHi);
      }
    }
    push(Op.Same, suffix);
  };

  run(0, a.length, 0, b.length);
  return { ops, approximate };
}

/** A row of the comparison view: a line, or a fold of `count` unchanged lines from `lines[from]`. */
export type DiffRow = DiffLine | { kind: "gap"; from: number; count: number };

/**
 * The rows the view shows: `context` unchanged lines stay beside each change and longer runs of
 * unchanged lines fold into a gap, unless their first line's index is in `expanded`. A fold of a
 * single line shows the line instead.
 */
export function diffRows(lines: readonly DiffLine[], context: number, expanded: ReadonlySet<number>): DiffRow[] {
  const rows: DiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i]!.kind !== "same") {
      rows.push(lines[i++]!);
      continue;
    }
    let end = i;
    while (end < lines.length && lines[end]!.kind === "same") end++;
    const before = i === 0 ? 0 : context;
    const after = end === lines.length ? 0 : context;
    const from = i + before;
    const count = end - after - from;
    // A loop, not spread arguments: a run may hold more lines than a call takes arguments.
    const folded = count > 1 && !expanded.has(from);
    for (let line = i; line < end; line++) {
      if (folded && line === from) {
        rows.push({ kind: "gap", from, count });
        line += count - 1;
      } else {
        rows.push(lines[line]!);
      }
    }
    i = end;
  }
  return rows;
}

/** Control characters (tab aside) and the marks that reorder text, which a line from a Host may carry. */
// eslint-disable-next-line no-control-regex
const invisible = /[\u0000-\u0008\u000a-\u001f\u007f؜‎‏‪-‮⁦-⁩]/g;

/**
 * A line as the view draws it: control characters become their visible symbols (U+2400 on) and
 * direction marks and overrides become U+FFFD, so what is shown is what the file holds.
 */
export function visibleText(text: string): string {
  return text.replace(invisible, (char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 ? String.fromCharCode(0x2400 + code) : code === 0x7f ? "␡" : "�";
  });
}
