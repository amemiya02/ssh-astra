import { fuzzyMatch, fuzzySpanLower } from "@/features/hosts/hostTree";
import { explicitTagQuery, hasHostTag } from "@/features/hosts/host-tags";

/**
 * `commands` are the focused Terminal's Command marks, shown only after the `@` prefix;
 * `directories` its Host's recent directories.
 */
export type PaletteGroup = "hosts" | "directories" | "tabs" | "actions" | "commands";

/** One row the command palette can show, whatever it opens or runs. */
export interface PaletteEntry {
  /** Unique across the palette, e.g. `host:<id>`. */
  id: string;
  group: PaletteGroup;
  title: string;
  /** Searched too, but ranked below the title (a Host's `user@address`). */
  detail?: string;
  /** Other words that should find it ("preferences" for Settings). */
  keywords?: string[];
  /** Hosts only: their Tags, ranked below the existing searchable fields. */
  tags?: readonly string[];
  /** Hosts and directories: 0 is the most recently opened or visited. */
  recent?: number;
  /** Hosts only: a tab of this Window already has a Terminal on it. */
  open?: true;
}

export interface RankedEntry<T extends PaletteEntry = PaletteEntry> {
  entry: T;
  id: string;
  /** Indexes of `title` that matched the query, for highlighting. */
  titleMatches: number[];
}

const groupOrder: Record<PaletteGroup, number> = { hosts: 0, directories: 1, tabs: 2, actions: 3, commands: 4 };
/** With no query, recently opened Hosts come first, then recent directories, then the other Hosts. */
const blankOrder = (entry: PaletteEntry) =>
  entry.group === "hosts" ? (entry.recent === undefined ? 1.5 : 0) : groupOrder[entry.group];

/** What a query searches: everything but commands, only actions (`>`), or only commands (`@`). */
export type PaletteScope = "all" | "actions" | "commands";

/** The query's scope prefix, if any, and the text after it. */
export function paletteScope(query: string): { scope: PaletteScope; text: string } {
  const q = query.trim();
  if (q.startsWith(">")) return { scope: "actions", text: q.slice(1).trim() };
  if (q.startsWith("@")) return { scope: "commands", text: q.slice(1).trim() };
  return { scope: "all", text: q };
}

const inScope = (scope: PaletteScope, group: PaletteGroup) =>
  scope === "all" ? group !== "commands" : group === scope;

const isWordChar = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/** Score from pre-computed span, avoiding allocating `number[]` when highlight indexes aren't needed. */
function scoreFromSpan(text: string, first: number, last: number, queryLength: number, contiguous: boolean): number {
  if (contiguous && first === 0) return 4000;
  if (contiguous && !isWordChar(text[first - 1])) return 3000 - first;
  if (contiguous) return 2000 - first;
  return 1000 - Math.min(999, (last - first + 1 - queryLength) * 10 + first);
}

/** Allocation-free score for non-title fields (`detail`, `keywords`, `tags`). */
function scoreOnly(text: string, lowerQuery: string): number {
  const span = fuzzySpanLower(text.toLowerCase(), lowerQuery);
  if (!span) return -Infinity;
  return scoreFromSpan(text, span.first, span.last, lowerQuery.length, span.contiguous);
}

/**
 * How well `text` matches `query`, higher is better, or `null`. In tiers: a prefix, then a
 * substring starting a word, then any substring, then the query's letters in order (tighter wins).
 */
function scoreTitle(text: string, query: string, lowerQuery: string): { score: number; indexes: number[] } | null {
  const lower = text.toLowerCase();
  const span = fuzzySpanLower(lower, lowerQuery);
  if (!span) return null;
  const indexes = fuzzyMatch(text, query)!;
  return { score: scoreFromSpan(text, span.first, span.last, lowerQuery.length, span.contiguous), indexes };
}

const byRecency = (a: PaletteEntry, b: PaletteEntry) => (a.recent ?? Infinity) - (b.recent ?? Infinity);
/** For matches equally good: open Hosts first, then the most recent. */
const byOpenThenRecency = (a: PaletteEntry, b: PaletteEntry) => Number(!a.open) - Number(!b.open) || byRecency(a, b);

/**
 * The palette's rows for `query`, best first. With no query: recently opened Hosts, recent
 * directories, the other Hosts, then tabs, then actions. With one: only matches, by how well the title (else detail or keywords)
 * matches; of equally good Hosts, open ones go first, then the most recent. A leading `>` keeps only actions and `@` only
 * commands, each in the order given until text follows the prefix.
 */
export function rankPalette<T extends PaletteEntry>(all: T[], query: string): RankedEntry<T>[] {
  const { scope, text: q } = paletteScope(query);
  const entries = all.filter((entry) => inScope(scope, entry.group));
  if (!q) {
    return [...entries]
      .sort((a, b) => blankOrder(a) - blankOrder(b) || byRecency(a, b))
      .map((entry) => ({ entry, id: entry.id, titleMatches: [] }));
  }

  const tag = scope === "all" ? explicitTagQuery(q) : undefined;
  if (tag !== undefined) {
    return entries
      .filter((entry) => entry.group === "hosts" && hasHostTag(entry.tags, tag))
      .sort(byOpenThenRecency)
      .map((entry) => ({ entry, id: entry.id, titleMatches: [] }));
  }

  const lowerQuery = q.toLowerCase();
  const scored: { entry: T; value: number; titleMatches: number[] }[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const title = scoreTitle(entry.title, q, lowerQuery);
    if (title) {
      scored.push({ entry, value: title.score, titleMatches: title.indexes });
      continue;
    }
    // Any title match beats any match elsewhere.
    let best = entry.detail ? scoreOnly(entry.detail, lowerQuery) : -Infinity;
    if (entry.keywords) {
      for (let k = 0; k < entry.keywords.length; k++) {
        const s = scoreOnly(entry.keywords[k]!, lowerQuery);
        if (s > best) best = s;
      }
    }
    if (best !== -Infinity) {
      scored.push({ entry, value: best - 5000, titleMatches: [] });
      continue;
    }
    if (entry.tags) {
      let bestTag = -Infinity;
      for (let t = 0; t < entry.tags.length; t++) {
        const s = scoreOnly(entry.tags[t]!, lowerQuery);
        if (s > bestTag) bestTag = s;
      }
      if (bestTag !== -Infinity) scored.push({ entry, value: bestTag - 10000, titleMatches: [] });
    }
  }
  return scored
    .sort((a, b) => b.value - a.value || byOpenThenRecency(a.entry, b.entry))
    .map(({ entry, titleMatches }) => ({ entry, id: entry.id, titleMatches }));
}
