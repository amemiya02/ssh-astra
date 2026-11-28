import { describe, expect, it } from "vitest";
import {
  activeBuiltInRules,
  builtInHighlightRules,
  compileHighlightRules,
  matchHighlightLines,
  maxHighlightLineLength,
  normalizeTerminalHighlighting,
  type BuiltInHighlightId,
  type HighlightRule,
} from "./terminal-highlighting";

function find(text: string, ...rules: HighlightRule[]) {
  return matchHighlightLines([text], compileHighlightRules(rules))[0]!;
}

describe("Terminal keyword highlighting", () => {
  it("finds plain text case-insensitively and treats punctuation literally", () => {
    expect(find("[OK] ok", { pattern: "[ok]", kind: "text", hue: "cyan", enabled: true })).toEqual([
      { start: 0, end: 4, hue: "cyan" },
    ]);
  });

  it("finds regular expression matches and skips disabled, invalid and zero-width rules", () => {
    expect(find("job 12 failed",
      { pattern: "\\d+", kind: "regex", hue: "yellow", enabled: true },
      { pattern: "^", kind: "regex", hue: "green", enabled: true },
      { pattern: "[", kind: "regex", hue: "magenta", enabled: true },
      { pattern: "failed", kind: "text", hue: "red", enabled: false },
    )).toEqual([{ start: 4, end: 6, hue: "yellow" }]);
  });

  it("lets the later rule win where two ranges overlap", () => {
    expect(find("warning",
      { pattern: "warning", kind: "text", hue: "yellow", enabled: true },
      { pattern: "^war", kind: "regex", hue: "red", enabled: true },
    )).toEqual([
      { start: 0, end: 3, hue: "red" },
      { start: 3, end: 7, hue: "yellow" },
    ]);
  });

  it("matches lines of 1,000 characters and skips an entire longer line", () => {
    const rule = { pattern: "x", kind: "text", hue: "blue", enabled: true } as const;
    expect(find("😀".repeat(999) + "x", rule)).toEqual([{ start: 1998, end: 1999, hue: "blue" }]);
    expect(find("x" + "😀".repeat(1000), rule)).toEqual([]);
  });

  it("recognizes built-in log words and valid IPv4 octets", () => {
    expect(find("ERROR warning Failed Success 192.168.0.1 256.1.1.1", ...activeBuiltInRules(everyRule))).toEqual([
      { start: 0, end: 5, hue: "red" },
      { start: 6, end: 13, hue: "yellow" },
      { start: 14, end: 20, hue: "red" },
      { start: 21, end: 28, hue: "green" },
      { start: 29, end: 40, hue: "cyan" },
    ]);
  });

  it("recognizes the info and debug log levels as whole words", () => {
    expect(find("[INFO] debug: information debugger Debug", ...activeBuiltInRules(everyRule))).toEqual([
      { start: 1, end: 5, hue: "blue" },
      { start: 7, end: 12, hue: "magenta" },
      { start: 35, end: 40, hue: "magenta" },
    ]);
  });

  it("recognizes MAC addresses written with colons, hyphens or Cisco dots, and nothing longer", () => {
    const macs = (text: string) => find(text, ...only("mac")).map(({ start, end }) => text.slice(start, end));
    expect(macs("ether 52:54:00:AB:cd:ef brd ff:ff:ff:ff:ff:ff.")).toEqual(["52:54:00:AB:cd:ef", "ff:ff:ff:ff:ff:ff"]);
    expect(macs("hw 00-1A-2b-3C-4d-5E or 001a.2b3c.4d5e")).toEqual(["00-1A-2b-3C-4d-5E", "001a.2b3c.4d5e"]);
    expect(macs("00:11:22:33:44:55:66 00:11-22:33:44:55 0g:11:22:33:44:55 x00:11:22:33:44:55 fe80::1")).toEqual([]);
  });

  it("recognizes web addresses without the punctuation that ends a sentence", () => {
    const urls = (text: string) => find(text, ...only("url")).map(({ start, end }) => text.slice(start, end));
    expect(urls("see https://example.com/a?b=1#c, or (http://10.0.0.1:8080/x).")).toEqual([
      "https://example.com/a?b=1#c",
      "http://10.0.0.1:8080/x",
    ]);
    expect(urls("mirror www.example.org/pub and ftp://files.example.net; not mailto:a@b or https://")).toEqual([
      "www.example.org/pub",
      "ftp://files.example.net",
    ]);
  });

  it("lets a web address win over the IPv4 address or log word inside it", () => {
    expect(find("http://192.168.0.1/info", ...activeBuiltInRules(everyRule))).toEqual([
      { start: 0, end: 23, hue: "blue" },
    ]);
  });

  it("finishes the built-in rules quickly on the longest line it highlights", () => {
    // The same cap guards the Worker's timeout for custom rules; built-in rules run on the window's thread.
    const worst = [
      "http://" + ".".repeat(maxHighlightLineLength - 7),
      "aa:".repeat(maxHighlightLineLength / 3),
      "a".repeat(maxHighlightLineLength),
      "1.".repeat(maxHighlightLineLength / 2),
      "www.".repeat(maxHighlightLineLength / 4),
    ];
    const matchers = compileHighlightRules(activeBuiltInRules(everyRule));
    const started = performance.now();
    for (let round = 0; round < 20; round++) matchHighlightLines(worst, matchers);
    expect((performance.now() - started) / 20).toBeLessThan(20);
  });
});

const everyRule = normalizeTerminalHighlighting({
  builtIn: true,
  builtInRules: Object.fromEntries(builtInHighlightRules.map(({ id }) => [id, true])),
});

function only(id: BuiltInHighlightId): HighlightRule[] {
  return builtInHighlightRules.filter((rule) => rule.id === id).map((rule) => ({ ...rule, enabled: true }));
}

describe("built-in rule choices", () => {
  it("keeps the earlier five on and the info, debug, MAC and web address rules off by default", () => {
    expect(activeBuiltInRules(normalizeTerminalHighlighting(undefined)).map(({ id }) => id))
      .toEqual(["errors", "warnings", "failures", "successes", "ipv4"]);
  });

  it("repairs stored choices: unknown ids dropped, missing ones defaulted, the master switch respected", () => {
    const repaired = normalizeTerminalHighlighting({ builtIn: true, builtInRules: { url: true, errors: false, bogus: true, mac: "yes" } });
    expect(repaired.builtInRules).not.toHaveProperty("bogus");
    expect(activeBuiltInRules(repaired).map(({ id }) => id)).toEqual(["warnings", "failures", "successes", "ipv4", "url"]);
    expect(activeBuiltInRules({ ...repaired, builtIn: false })).toEqual([]);
    expect(normalizeTerminalHighlighting({ builtIn: false, builtInRules: [] }).builtInRules)
      .toEqual(normalizeTerminalHighlighting(undefined).builtInRules);
  });
});
