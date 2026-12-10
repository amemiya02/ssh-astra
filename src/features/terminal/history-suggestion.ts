import { fuzzySpanLower } from "@/features/hosts/hostTree";
import type { HistoryEntry } from "@/lib/ipc/command-history";
import { findDangerousCommands } from "./dangerous-commands";

export type { HistoryEntry };

const maxCommandLength = 512;
const nonPrintable = /[\p{C}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/u;
/** A command weighs half as much after this many days unused. */
const halfLifeDays = 7;
const day = 24 * 60 * 60 * 1000;
const halfLifeMs = halfLifeDays * day;

export function isPlainCommandText(text: string): boolean {
  return text.length <= maxCommandLength && !nonPrintable.test(text);
}

/** More uses weigh more; each week since the last one halves the weight. */
function historyScore({ count, lastUsed }: HistoryEntry, now: number): number {
  const age = Math.max(0, now - lastUsed);
  return Math.log2(1 + Math.max(1, count)) * 0.5 ** (age / halfLifeMs);
}

/** 0: starts with `query` (same case); 1: contains it (any case); 2: has its letters in order. */
function matchTier(command: string, query: string, lowerQuery: string): number | undefined {
  if (command.startsWith(query)) return 0;
  const lowerCommand = command.toLowerCase();
  if (lowerCommand.includes(lowerQuery)) return 1;
  return fuzzySpanLower(lowerCommand, lowerQuery) ? 2 : undefined;
}

/**
 * The commands matching `query`, best first: prefix matches before substring matches before
 * scattered letters, and within each by uses weighed against how long ago the last one was.
 */
export function rankHistory(entries: readonly HistoryEntry[], query: string, now: number): HistoryEntry[] {
  const lowerQuery = query.toLowerCase();
  const scored: { entry: HistoryEntry; tier: number; score: number }[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const tier = matchTier(entry.command, query, lowerQuery);
    if (tier !== undefined) scored.push({ entry, tier, score: historyScore(entry, now) });
  }
  scored.sort((a, b) => a.tier - b.tier || b.score - a.score || b.entry.lastUsed - a.entry.lastUsed);
  return scored.map(({ entry }) => entry);
}

/**
 * The rest of the best ranked command starting with `prefix`, never a dangerous one
 * (`findDangerousCommands`). An exact match has no suffix.
 */
export function selectHistorySuffix(entries: readonly HistoryEntry[], prefix: string, now: number): string | undefined {
  if (!prefix || prefix.startsWith(" ") || !isPlainCommandText(prefix)) return;
  let best: HistoryEntry | undefined;
  let bestScore = -1;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (!entry.command.startsWith(prefix)) continue;
    const score = historyScore(entry, now);
    if (best && (score < bestScore || (score === bestScore && entry.lastUsed <= best.lastUsed))) continue;
    if (!isPlainCommandText(entry.command) || findDangerousCommands(entry.command).length > 0) continue;
    best = entry;
    bestScore = score;
  }
  const suffix = best?.command.slice(prefix.length);
  // A leading mark can change the last typed glyph instead of appearing after it.
  return suffix && !/^\p{M}/u.test(suffix) ? suffix : undefined;
}
