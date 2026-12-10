import {
  compileHighlightRules,
  compilePatterns,
  matchHighlightLines,
  matchPatternLines,
  type HighlightMatch,
  type HighlightRule,
  type PatternHit,
  type PatternRule,
} from "./terminal-highlighting";

/** Keyword highlights ask for colours; Triggers (`triggers: true`) ask which rules matched each line, and where. */
export type HighlightRequest =
  | { lines: string[]; rules: HighlightRule[]; triggers?: undefined }
  | { lines: string[]; rules: PatternRule[]; triggers: true };

export type HighlightReply = { ruleStarted: number } | { matches: HighlightMatch[][] } | { hits: PatternHit[][] };

let cachedHighlightKey = "";
let cachedHighlightMatchers: ReturnType<typeof compileHighlightRules> = [];
let cachedTriggerKey = "";
let cachedTriggerMatchers: ReturnType<typeof compilePatterns> = [];

function getHighlightMatchers(rules: readonly HighlightRule[]) {
  const key = JSON.stringify(rules);
  if (key !== cachedHighlightKey) {
    cachedHighlightKey = key;
    cachedHighlightMatchers = compileHighlightRules(rules);
  }
  return cachedHighlightMatchers;
}

function getTriggerMatchers(rules: readonly PatternRule[]) {
  const key = JSON.stringify(rules);
  if (key !== cachedTriggerKey) {
    cachedTriggerKey = key;
    cachedTriggerMatchers = compilePatterns(rules);
  }
  return cachedTriggerMatchers;
}

/** Reports each regular expression as it starts, so a slow one can be timed out and skipped. */
function* observing<T extends { index: number }>(rules: readonly PatternRule[], matchers: readonly T[]) {
  for (const matcher of matchers) {
    if (rules[matcher.index]?.kind === "regex") {
      self.postMessage({ ruleStarted: matcher.index } satisfies HighlightReply);
    }
    yield matcher;
  }
}

self.addEventListener("message", ({ data }: MessageEvent<HighlightRequest>) => {
  const { lines } = data;
  if (data.triggers) {
    self.postMessage({ hits: matchPatternLines(lines, observing(data.rules, getTriggerMatchers(data.rules))) } satisfies HighlightReply);
  } else {
    self.postMessage({ matches: matchHighlightLines(lines, observing(data.rules, getHighlightMatchers(data.rules))) } satisfies HighlightReply);
  }
});
