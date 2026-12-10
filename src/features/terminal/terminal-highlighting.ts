import { escapeRegExp } from "@/lib/utils";
import { ansiHues, type AnsiHue } from "@/theme/monogram-ink";

export interface HighlightRule {
  pattern: string;
  kind: "text" | "regex";
  hue: AnsiHue;
  enabled: boolean;
}

export interface CustomHighlightRule extends HighlightRule {
  id: string;
}

export interface TerminalHighlighting {
  /** All built-in rules on or off; `builtInRules` keeps the choice of each while they are off. */
  builtIn: boolean;
  builtInRules: Record<BuiltInHighlightId, boolean>;
  rules: CustomHighlightRule[];
}

export interface HighlightMatch {
  /** Offsets into the original string in UTF-16 code units. */
  start: number;
  end: number;
  hue: AnsiHue;
}

export const maxHighlightLineLength = 1_000;
const maxHighlightRules = 50;

const ipOctet = "(?:25[0-5]|2[0-4]\\d|1\\d{2}|[1-9]?\\d)";

const hex = "[\\da-f]";
/** Six pairs split by one kind of separator, or Cisco's three dotted quads; never part of a longer run. */
const macAddress = [
  `(?<!\\w|${hex}[:-])${hex}{2}([:-])${hex}{2}(?:\\1${hex}{2}){4}(?!\\w|[:-]${hex})`,
  `(?<!\\w|${hex}\\.)${hex}{4}\\.${hex}{4}\\.${hex}{4}(?!\\w|\\.${hex})`,
].join("|");
/** A web address ends before trailing sentence punctuation; every start needs a scheme or `www.`, so a line costs linear time. */
const webAddress = "\\b(?:(?:https?|ftp|sftp|ssh|file)://|www\\.)[^\\s<>\"'`]*[^\\s<>\"'`.,;:!?)\\]}]";

/**
 * Each built-in rule the user can turn on, in precedence order (later wins). `enabled` is its default:
 * the first five were the whole set before the others were added, so they start on.
 */
export const builtInHighlightRules = [
  { id: "errors", pattern: "\\berrors?\\b", kind: "regex", hue: "red", enabled: true },
  { id: "warnings", pattern: "\\bwarn(?:ings?)?\\b", kind: "regex", hue: "yellow", enabled: true },
  { id: "failures", pattern: "\\bfail(?:ed|ures?)?\\b", kind: "regex", hue: "red", enabled: true },
  { id: "successes", pattern: "\\b(?:succeeded|success(?:ful)?)\\b", kind: "regex", hue: "green", enabled: true },
  { id: "info", pattern: "\\binfo\\b", kind: "regex", hue: "blue", enabled: false },
  { id: "debug", pattern: "\\bdebug\\b", kind: "regex", hue: "magenta", enabled: false },
  { id: "ipv4", pattern: `\\b(?:${ipOctet}\\.){3}${ipOctet}\\b`, kind: "regex", hue: "cyan", enabled: true },
  { id: "mac", pattern: macAddress, kind: "regex", hue: "cyan", enabled: false },
  { id: "url", pattern: webAddress, kind: "regex", hue: "blue", enabled: false },
] as const satisfies readonly (HighlightRule & { id: string })[];

export type BuiltInHighlightId = (typeof builtInHighlightRules)[number]["id"];
export type BuiltInHighlightRule = HighlightRule & { id: BuiltInHighlightId };

const defaultBuiltInRules = Object.fromEntries(
  builtInHighlightRules.map(({ id, enabled }) => [id, enabled]),
) as Record<BuiltInHighlightId, boolean>;

/** The built-in rules that are on, in precedence order. */
export function activeBuiltInRules({ builtIn, builtInRules }: TerminalHighlighting): BuiltInHighlightRule[] {
  return builtIn ? builtInHighlightRules.filter(({ id }) => builtInRules[id]).map((rule) => ({ ...rule, enabled: true })) : [];
}

export const maxCustomHighlightRules = maxHighlightRules - builtInHighlightRules.length;
export const defaultTerminalHighlighting: TerminalHighlighting = { builtIn: true, builtInRules: defaultBuiltInRules, rules: [] };

/** Rules are case-insensitive; a text rule matches its text literally. */
export function highlightExpression(kind: HighlightRule["kind"], pattern: string): RegExp {
  return new RegExp(kind === "text" ? escapeRegExp(pattern) : pattern, "giu");
}

export function isValidHighlightPattern(kind: HighlightRule["kind"], pattern: string): boolean {
  if (!pattern) return false;
  try {
    highlightExpression(kind, pattern);
    return true;
  } catch {
    return false;
  }
}

export function normalizeTerminalHighlighting(raw: unknown): TerminalHighlighting {
  if (typeof raw !== "object" || raw === null) return defaultTerminalHighlighting;
  const { builtIn, builtInRules, rules } = raw as Partial<TerminalHighlighting>;
  const chosen = typeof builtInRules === "object" && builtInRules !== null ? builtInRules : {};
  const ids = new Set<string>();
  const normalized: CustomHighlightRule[] = [];
  for (const rule of Array.isArray(rules) ? rules.slice(0, maxCustomHighlightRules) : []) {
    if (
      !rule || typeof rule.id !== "string" || !rule.id || ids.has(rule.id) ||
      typeof rule.pattern !== "string" || (rule.kind !== "text" && rule.kind !== "regex")
    ) continue;
    ids.add(rule.id);
    normalized.push({
      id: rule.id,
      pattern: rule.pattern,
      kind: rule.kind,
      hue: ansiHues.includes(rule.hue) ? rule.hue : "cyan",
      enabled: rule.enabled === true,
    });
  }
  return {
    builtIn: typeof builtIn === "boolean" ? builtIn : defaultTerminalHighlighting.builtIn,
    builtInRules: Object.fromEntries(builtInHighlightRules.map(({ id, enabled }) => {
      const value: unknown = Object.hasOwn(chosen, id) ? (chosen as Record<string, unknown>)[id] : undefined;
      return [id, typeof value === "boolean" ? value : enabled];
    })) as Record<BuiltInHighlightId, boolean>,
    rules: normalized,
  };
}

export function isHighlightableLine(text: string): boolean {
  return text.length <= maxHighlightLineLength ||
    (text.length <= maxHighlightLineLength * 2 && [...text].length <= maxHighlightLineLength);
}

/** Compiles rules once per configuration. Later rules take priority when matches overlap. */
export function compileHighlightRules(rules: readonly HighlightRule[]) {
  return compilePatterns(rules).map((matcher) => ({ ...matcher, color: ansiHues.indexOf(rules[matcher.index]!.hue) + 1 }));
}

/** A pattern without a colour, as Triggers use them. */
export type PatternRule = Pick<HighlightRule, "pattern" | "kind" | "enabled">;

/** Compiles the enabled, valid patterns, each with its index in `rules`. */
export function compilePatterns(rules: readonly PatternRule[]) {
  return rules.slice(0, maxHighlightRules).flatMap(({ pattern, kind, enabled }, index) => {
    if (!enabled || !pattern) return [];
    try {
      return [{ index, expression: highlightExpression(kind, pattern) }];
    } catch {
      return [];
    }
  });
}

type PatternMatcher = ReturnType<typeof compilePatterns>[number];

/** Which rule matched a line, and where (UTF-16 offsets, end exclusive). */
export interface PatternHit {
  rule: number;
  ranges: [start: number, end: number][];
}

const maxRangesPerHit = 50;

/** For each line, every rule that matches it with a non-empty match, in rule order. */
export function matchPatternLines(texts: readonly string[], matchers: Iterable<PatternMatcher>): PatternHit[][] {
  const hits = texts.map((): PatternHit[] => []);
  for (const { index: rule, expression } of matchers) {
    for (const [index, text] of texts.entries()) {
      const ranges: PatternHit["ranges"] = [];
      for (const match of text.matchAll(expression)) {
        if (!match[0]) continue;
        ranges.push([match.index, match.index + match[0].length]);
        if (ranges.length >= maxRangesPerHit) break;
      }
      if (ranges.length) hits[index]!.push({ rule, ranges });
    }
  }
  return hits;
}

type HighlightMatcher = ReturnType<typeof compileHighlightRules>[number];

export function matchHighlightLines(texts: readonly string[], matchers: Iterable<HighlightMatcher>): HighlightMatch[][] {
  const colors: (Uint8Array | null)[] = new Array<Uint8Array | null>(texts.length).fill(null);
  const eligible = texts.map((text) => text.length > 0 && isHighlightableLine(text));
  for (const { expression, color } of matchers) {
    for (let index = 0; index < texts.length; index++) {
      if (!eligible[index]) continue;
      const text = texts[index]!;
      expression.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = expression.exec(text)) !== null) {
        if (match[0].length === 0) {
          expression.lastIndex++;
          continue;
        }
        let line = colors[index];
        if (!line) colors[index] = line = new Uint8Array(text.length);
        line.fill(color, match.index, match.index + match[0].length);
      }
    }
  }
  return colors.map((line) => {
    if (!line) return [];
    const matches: HighlightMatch[] = [];
    for (let start = 0; start < line.length;) {
      const color = line[start]!;
      let end = start + 1;
      while (line[end] === color) end++;
      const hue = ansiHues[color - 1];
      if (hue) matches.push({ start, end, hue });
      start = end;
    }
    return matches;
  });
}
