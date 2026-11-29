import { describe, expect, it } from "vitest";
import { compareTexts, diffRows, visibleText, type DiffLine } from "./text-diff";

/** A diff as `" a"`, `"-b"`, `"+c"` lines, the way a unified diff prints them. */
const unified = (lines: readonly DiffLine[]) =>
  lines.map((line) => (line.kind === "same" ? " " : line.kind === "removed" ? "-" : "+") + line.text);

describe("compareTexts", () => {
  it("marks a changed line as removed then added, between unchanged lines", () => {
    const result = compareTexts("a\nb\nc\n", "a\nB\nc\n");
    expect(unified(result.lines)).toEqual([" a", "-b", "+B", " c"]);
    expect(result).toMatchObject({ added: 1, removed: 1, identical: false, approximate: false });
  });

  it("numbers each line by its place in its own file", () => {
    const { lines } = compareTexts("one\ntwo\nthree", "zero\none\nthree");
    expect(lines).toEqual([
      { kind: "added", right: 1, text: "zero" },
      { kind: "same", left: 1, right: 2, text: "one" },
      { kind: "removed", left: 2, text: "two" },
      { kind: "same", left: 3, right: 3, text: "three" },
    ]);
  });

  it("reports identical texts with no lines", () => {
    expect(compareTexts("same\n", "same\n")).toMatchObject({ identical: true, lines: [], added: 0, removed: 0 });
  });

  it("compares an empty file with a full one", () => {
    expect(unified(compareTexts("", "a\nb\n").lines)).toEqual(["+a", "+b"]);
    expect(unified(compareTexts("a\nb\n", "").lines)).toEqual(["-a", "-b"]);
  });

  it("compares lines without their line breaks and names each file's line endings", () => {
    const result = compareTexts("a\r\nb\r\n", "a\nb\n");
    expect(result.identical).toBe(false);
    expect(unified(result.lines)).toEqual([" a", " b"]);
    expect(result.lineEndings).toEqual({ left: "crlf", right: "lf" });
    expect(compareTexts("a\r\nb\nc", "c").lineEndings).toEqual({ left: "mixed", right: "none" });
  });

  it("says which file has no line break at the end", () => {
    const result = compareTexts("a\nb", "a\nb\n");
    expect(unified(result.lines)).toEqual([" a", " b"]);
    expect(result.finalNewline).toEqual({ left: false, right: true });
  });

  it("finds the shortest comparison, and every one turns the left file into the right", () => {
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const lines = () => Array.from({ length: Math.floor(random() * 12) }, () => "abcd"[Math.floor(random() * 4)]!);
    for (let round = 0; round < 500; round++) {
      const a = lines();
      const b = lines();
      const result = compareTexts(a.join("\n"), b.join("\n"));
      if (result.identical) continue;
      expect(result.lines.filter((line) => line.kind !== "added").map((line) => line.text)).toEqual(a);
      expect(result.lines.filter((line) => line.kind !== "removed").map((line) => line.text)).toEqual(b);
      expect(result.added + result.removed).toBe(a.length + b.length - 2 * longestCommon(a, b));
    }
  });

  it("shows a changed part as whole blocks once the budget is spent, still correct", () => {
    const left = Array.from({ length: 200 }, (_, i) => `line ${i}`);
    const right = left.map((line, i) => (i % 2 ? line : `${line} changed`));
    const result = compareTexts(left.join("\n"), right.join("\n"), 50);
    expect(result.approximate).toBe(true);
    expect(result.lines.filter((line) => line.kind !== "added").map((line) => line.text)).toEqual(left);
    expect(result.lines.filter((line) => line.kind !== "removed").map((line) => line.text)).toEqual(right);
    expect(compareTexts(left.join("\n"), right.join("\n")).approximate).toBe(false);
  });

  it("compares two large, very different files within the budget", () => {
    const left = Array.from({ length: 100_000 }, (_, i) => `left ${i % 997}`).join("\n");
    const right = Array.from({ length: 100_000 }, (_, i) => `right ${i % 991}`).join("\n");
    const started = performance.now();
    const result = compareTexts(left, right);
    expect(performance.now() - started).toBeLessThan(5000);
    expect(result).toMatchObject({ added: 100_000, removed: 100_000 });
    expect(diffRows(result.lines, 3, new Set())).toHaveLength(200_000);
  });
});

/** Length of the longest common subsequence, by the textbook table: an independent check. */
function longestCommon(a: readonly string[], b: readonly string[]): number {
  const table = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      table[i]![j] = a[i - 1] === b[j - 1] ? table[i - 1]![j - 1]! + 1 : Math.max(table[i - 1]![j]!, table[i]![j - 1]!);
    }
  }
  return table[a.length]![b.length]!;
}

describe("diffRows", () => {
  const numbered = (count: number, change?: number) =>
    Array.from({ length: count }, (_, i) => (i + 1 === change ? `changed ${i + 1}` : `line ${i + 1}`)).join("\n");
  const shape = (rows: ReturnType<typeof diffRows>) =>
    rows.map((row) => (row.kind === "gap" ? `…${row.count}` : row.kind === "same" ? row.left : row.kind));

  it("keeps a few unchanged lines around each change and folds the rest", () => {
    const { lines } = compareTexts(numbered(20), numbered(20, 10));
    expect(shape(diffRows(lines, 3, new Set()))).toEqual(["…6", 7, 8, 9, "removed", "added", 11, 12, 13, "…7"]);
  });

  it("shows a fold that is opened, and never folds a single line", () => {
    const { lines } = compareTexts(numbered(9), numbered(9, 5));
    expect(shape(diffRows(lines, 3, new Set()))).toEqual([1, 2, 3, 4, "removed", "added", 6, 7, 8, 9]);
    const long = compareTexts(numbered(20), numbered(20, 10)).lines;
    const [gap] = diffRows(long, 3, new Set());
    expect(gap).toEqual({ kind: "gap", from: 0, count: 6 });
    expect(shape(diffRows(long, 3, new Set([0])))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, "removed", "added", 11, 12, 13, "…7"]);
  });

  it("folds every line of files whose lines all match", () => {
    const { lines } = compareTexts("a\nb\nc\nd", "a\nb\nc\nd\n");
    expect(shape(diffRows(lines, 3, new Set()))).toEqual(["…4"]);
  });
});

describe("visibleText", () => {
  it("shows control characters and direction overrides as visible marks, keeping tabs", () => {
    expect(visibleText("a\tb\u0000c\u001bd\u007f")).toBe("a\tb␀c␛d␡");
    expect(visibleText("user‮exe.txt")).toBe("user�exe.txt");
    expect(visibleText("plain text 中文")).toBe("plain text 中文");
  });
});
