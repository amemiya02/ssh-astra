import { describe, expect, it } from "vitest";
import {
  defaultScreenSelectKinds,
  findScreenMatches,
  hintLabels,
  normalizeScreenSelectPattern,
  pressHintKey,
  screenHints,
  type ScreenRow,
  type ScreenSelectPatterns,
} from "./screen-select";

/** Rows of plain one-column characters. */
const rows = (...texts: (string | [string, "wrapped"])[]): ScreenRow[] => texts.map((entry) => {
  const [text, wrapped] = typeof entry === "string" ? [entry, false] : [entry[0], true];
  return { text, columns: [...Array(text.length + 1).keys()], wrapped };
});

const defaults: ScreenSelectPatterns = { kinds: defaultScreenSelectKinds, pattern: "" };
const texts = (screen: ScreenRow[], patterns = defaults) => findScreenMatches(screen, patterns).map(({ kind, text }) => [kind, text]);

describe("findScreenMatches", () => {
  it("finds URLs, paths, IP addresses, hashes and UUIDs on the screen, in order", () => {
    expect(texts(rows(
      "see https://example.com/docs/a_b?x=1. then",
      "edit src/main.rs:12:4 or /etc/hosts",
      "ping 192.168.1.20 and fe80::1ff:fe23:4567:890a",
      "commit 3f9c2ab1 id 123e4567-e89b-12d3-a456-426614174000",
    ))).toEqual([
      ["url", "https://example.com/docs/a_b?x=1"],
      ["path", "src/main.rs:12:4"],
      ["path", "/etc/hosts"],
      ["ip", "192.168.1.20"],
      ["ip", "fe80::1ff:fe23:4567:890a"],
      ["hash", "3f9c2ab1"],
      ["uuid", "123e4567-e89b-12d3-a456-426614174000"],
    ]);
  });

  it("keeps the longer match where two overlap, so a URL is not also a path", () => {
    expect(texts(rows("open http://10.0.0.1/a/b now"))).toEqual([["url", "http://10.0.0.1/a/b"]]);
  });

  it("finds numbers and a custom pattern only when chosen", () => {
    const screen = rows("took 1234 ms, ticket ABC-42, hash deadbeef0");
    expect(texts(screen)).toEqual([["hash", "deadbeef0"]]);
    expect(texts(screen, { kinds: ["number"], pattern: "[A-Z]+-\\d+" })).toEqual([
      ["number", "1234"],
      ["custom", "ABC-42"],
    ]);
  });

  it("joins wrapped rows, so a URL broken across rows is one match", () => {
    const [match] = findScreenMatches(rows("go https://exa", ["mple.com/x", "wrapped"]), defaults);
    expect(match).toMatchObject({
      text: "https://example.com/x",
      start: { row: 0, column: 3 },
      end: { row: 1, column: 10 },
    });
  });

  it("gives cell columns, which differ from text offsets after a wide character", () => {
    // 中 takes two cells.
    const screen: ScreenRow[] = [{ text: "中 /tmp/a", columns: [0, 2, 3, 4, 5, 6, 7, 8, 9], wrapped: false }];
    expect(findScreenMatches(screen, defaults)[0]).toMatchObject({
      text: "/tmp/a", start: { row: 0, column: 3 }, end: { row: 0, column: 9 },
    });
  });
});

describe("hintLabels", () => {
  it("gives one letter each while there are enough letters", () => {
    expect(hintLabels(3)).toEqual(["a", "s", "d"]);
  });

  it("uses two-letter labels for the rest, none starting with a one-letter label", () => {
    const labels = hintLabels(30);
    expect(labels).toHaveLength(30);
    expect(new Set(labels).size).toBe(30);
    const singles = labels.filter((label) => label.length === 1);
    expect(singles.length).toBeGreaterThan(0);
    for (const label of labels.filter((label) => label.length === 2)) {
      expect(singles).not.toContain(label[0]);
    }
    expect(labels.every((label) => label.length <= 2)).toBe(true);
  });

  it("stops at what two letters can label", () => {
    expect(hintLabels(10_000)).toHaveLength(26 * 26);
  });
});

describe("screenHints", () => {
  it("gives the same text one label, the shortest to the matches nearest the bottom", () => {
    const hints = screenHints(findScreenMatches(rows("/a/b", "/c/d", "/a/b"), defaults));
    expect(hints.map(({ label, text, matches }) => [label, text, matches.length])).toEqual([
      ["a", "/a/b", 2],
      ["s", "/c/d", 1],
    ]);
  });
});

describe("pressHintKey", () => {
  const hints = screenHints(findScreenMatches(rows(...Array.from({ length: 30 }, (_, i) => `/dir/f${i}`)), defaults));

  it("chooses the hint whose label is typed, and asks to paste when a letter was upper case", () => {
    expect(pressHintKey(hints, "", "a")).toEqual({ chosen: hints[0], paste: false });
    expect(pressHintKey(hints, "", "A")).toEqual({ chosen: hints[0], paste: true });
  });

  it("waits for the second letter of a two-letter label", () => {
    const two = hints.find(({ label }) => label.length === 2)!;
    expect(pressHintKey(hints, "", two.label[0]!)).toEqual({ typed: two.label[0] });
    expect(pressHintKey(hints, two.label[0]!, two.label[1]!.toUpperCase())).toEqual({ chosen: two, paste: true });
  });

  it("ignores a letter no label continues with", () => {
    expect(pressHintKey(screenHints(findScreenMatches(rows("/a/b"), defaults)), "", "z")).toBeNull();
  });
});

describe("normalizeScreenSelectPattern", () => {
  it("keeps a valid pattern and drops one that does not compile or matches empty text", () => {
    expect(normalizeScreenSelectPattern("[A-Z]+-\\d+")).toBe("[A-Z]+-\\d+");
    expect(normalizeScreenSelectPattern("(")).toBe("");
    expect(normalizeScreenSelectPattern("x*")).toBe("");
    expect(normalizeScreenSelectPattern(42)).toBe("");
  });
});
