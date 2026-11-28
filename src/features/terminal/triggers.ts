import { tagKey } from "@/features/hosts/host-tags";
import { defineSection } from "@/lib/storage";
import { ansiHues, type AnsiHue } from "@/theme/monogram-ink";
import { highlightExpression, isValidHighlightPattern, type HighlightRule } from "./terminal-highlighting";

/** What a Trigger does when it fires. */
export type TriggerAction =
  | { type: "highlight"; hue: AnsiHue }
  | { type: "notify" }
  /** Shows `text` (or the Trigger's name when blank) at the end of the matched line. */
  | { type: "hint"; text: string };

export type TriggerActionType = TriggerAction["type"];
export const triggerActionTypes = ["highlight", "notify", "hint"] as const satisfies readonly TriggerActionType[];

/** Which Terminals a Trigger watches: all of them (Local terminals too), those of Hosts with one of the Tags, or of the Hosts named. */
export type TriggerScope =
  | { type: "all" }
  | { type: "tags"; tags: string[] }
  | { type: "hosts"; hostIds: string[] };

export type TriggerScopeType = TriggerScope["type"];

/**
 * A user's rule: when a logical line of Terminal output (control sequences removed) matches
 * `pattern`, run `action`, then wait `cooldownSeconds` before it fires again in that Terminal.
 */
export interface Trigger {
  /** Stable, so sync can carry each Trigger as its own item (ADR 0003). */
  id: string;
  name: string;
  pattern: string;
  kind: HighlightRule["kind"];
  enabled: boolean;
  scope: TriggerScope;
  action: TriggerAction;
  cooldownSeconds: number;
}

export interface TriggerSettings {
  rules: Trigger[];
}

export const maxTriggers = 50;
export const maxTriggerNameLength = 80;
export const maxTriggerPatternLength = 500;
export const maxTriggerHintLength = 200;
export const maxTriggerCooldownSeconds = 86_400;
export const defaultTriggerCooldownSeconds = 10;
const maxScopeEntries = 100;

/** Strings a pattern is tried on; one that matches any of them with nothing would fire on every line. */
const emptyProbes = ["", " ", "\t", "a", "Z", "0", "_", "-", ".", ":", "/", "é", "中", "ab cd", " "];

/** Whether the pattern can match an empty string (checked on a set of short sample lines). */
export function matchesEmptyText(kind: Trigger["kind"], pattern: string): boolean {
  if (!pattern) return true;
  if (kind === "text") return false;
  let expression: RegExp;
  try {
    expression = highlightExpression(kind, pattern);
  } catch {
    return false;
  }
  return emptyProbes.some((probe) => [...probe.matchAll(expression)].some((match) => match[0] === ""));
}

export type TriggerPatternProblem = "invalid" | "matchesEmpty" | "tooLong";

export function triggerPatternProblem(kind: Trigger["kind"], pattern: string): TriggerPatternProblem | null {
  if (pattern.length > maxTriggerPatternLength) return "tooLong";
  if (pattern && !isValidHighlightPattern(kind, pattern)) return "invalid";
  return matchesEmptyText(kind, pattern) ? "matchesEmpty" : null;
}

export interface TriggerTarget {
  /** The Host of a remote Terminal; none for a Local terminal. */
  hostId?: string;
  tags?: readonly string[];
}

export function triggerApplies({ scope }: Trigger, { hostId, tags = [] }: TriggerTarget): boolean {
  switch (scope.type) {
    case "all": return true;
    case "hosts": return hostId !== undefined && scope.hostIds.includes(hostId);
    case "tags": {
      if (hostId === undefined) return false;
      const wanted = new Set(scope.tags.map(tagKey));
      return tags.some((tag) => wanted.has(tagKey(tag)));
    }
  }
}

export function newTrigger(id: string): Trigger {
  return {
    id,
    name: "",
    pattern: "",
    kind: "text",
    enabled: true,
    scope: { type: "all" },
    action: { type: "notify" },
    cooldownSeconds: defaultTriggerCooldownSeconds,
  };
}

const clip = (value: unknown, max: number) => typeof value === "string" ? Array.from(value.trim()).slice(0, max).join("") : "";

function uniqueStrings(values: unknown, key: (value: string) => string = (value) => value): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of Array.isArray(values) ? values : []) {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text || seen.has(key(text))) continue;
    seen.add(key(text));
    result.push(text);
    if (result.length >= maxScopeEntries) break;
  }
  return result;
}

function parseScope(raw: unknown): TriggerScope {
  const scope = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {};
  if (scope.type === "tags") return { type: "tags", tags: uniqueStrings(scope.tags, tagKey) };
  if (scope.type === "hosts") return { type: "hosts", hostIds: uniqueStrings(scope.hostIds) };
  return { type: "all" };
}

function parseAction(raw: unknown): TriggerAction | undefined {
  const action = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {};
  switch (action.type) {
    case "highlight": return { type: "highlight", hue: ansiHues.find((hue) => hue === action.hue) ?? "yellow" };
    case "notify": return { type: "notify" };
    case "hint": return { type: "hint", text: clip(action.text, maxTriggerHintLength) };
  }
}

function parseTrigger(raw: unknown): Trigger | undefined {
  if (typeof raw !== "object" || raw === null) return;
  const rule = raw as Record<string, unknown>;
  const { id, pattern, kind, cooldownSeconds } = rule;
  if (typeof id !== "string" || !id || typeof pattern !== "string" || (kind !== "text" && kind !== "regex")) return;
  if (triggerPatternProblem(kind, pattern)) return;
  const action = parseAction(rule.action);
  if (!action) return;
  return {
    id,
    name: clip(rule.name, maxTriggerNameLength),
    pattern,
    kind,
    enabled: rule.enabled === true,
    scope: parseScope(rule.scope),
    action,
    cooldownSeconds: Number.isSafeInteger(cooldownSeconds) && (cooldownSeconds as number) >= 0 &&
      (cooldownSeconds as number) <= maxTriggerCooldownSeconds
      ? cooldownSeconds as number
      : defaultTriggerCooldownSeconds,
  };
}

export function normalizeTriggers(raw: unknown): TriggerSettings {
  const saved = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>).rules : undefined;
  const ids = new Set<string>();
  const rules: Trigger[] = [];
  for (const item of Array.isArray(saved) ? saved : []) {
    const trigger = parseTrigger(item);
    if (!trigger || ids.has(trigger.id)) continue;
    ids.add(trigger.id);
    rules.push(trigger);
    if (rules.length >= maxTriggers) break;
  }
  return { rules };
}

/** Portable: sync carries each rule as a `trigger` item by id (ADR 0003). */
export const triggerSetting = defineSection<TriggerSettings>("triggers", { rules: [] }, normalizeTriggers);
