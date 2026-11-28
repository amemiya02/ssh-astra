import { tagKey } from "@/features/hosts/host-tags";
import { defineSection } from "@/lib/storage";
import { ansiHues, type AnsiHue } from "@/theme/monogram-ink";
import { highlightExpression, isValidHighlightPattern, type HighlightRule } from "./terminal-highlighting";

/** What a Trigger does when it fires. */
export type TriggerAction =
  | { type: "highlight"; hue: AnsiHue }
  | { type: "notify" }
  /** Shows `text` (or the Trigger's name when blank) at the end of the matched line. */
  | { type: "hint"; text: string }
  /**
   * Types `text` (one line, no control characters) into the Terminal, then Enter when `enter` is set.
   * It is saved in plain text and synced, so it never holds a secret; the app asks once per Host
   * before the first send (`trigger-send.ts`).
   */
  | { type: "send"; text: string; enter: boolean };

export type TriggerActionType = TriggerAction["type"];
export const triggerActionTypes = ["highlight", "notify", "hint", "send"] as const satisfies readonly TriggerActionType[];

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
export const maxTriggerSendLength = 500;
export const maxTriggerCooldownSeconds = 86_400;
export const defaultTriggerCooldownSeconds = 10;
/** A send Trigger waits at least this long whatever its cooldown, so it cannot loop on the output it causes. */
export const minTriggerSendCooldownSeconds = 1;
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

/** Whether a send Trigger's pattern matches its own text, so the echo of what it types would fire it again. */
export function matchesOwnSendText(kind: Trigger["kind"], pattern: string, text: string): boolean {
  if (!pattern || !isValidHighlightPattern(kind, pattern)) return false;
  return highlightExpression(kind, pattern).test(text);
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

/** A send Trigger's text: line breaks become spaces, other control and format characters go. */
export function triggerSendText(value: unknown): string {
  if (typeof value !== "string") return "";
  return clip(value.replace(/\r\n|\r|\n/g, " ").replace(/[\p{Cc}\p{Cf}]/gu, ""), maxTriggerSendLength);
}

function parseAction(raw: unknown): TriggerAction | undefined {
  const action = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {};
  switch (action.type) {
    case "highlight": return { type: "highlight", hue: ansiHues.find((hue) => hue === action.hue) ?? "yellow" };
    case "notify": return { type: "notify" };
    case "hint": return { type: "hint", text: clip(action.text, maxTriggerHintLength) };
    case "send": {
      const text = triggerSendText(action.text);
      return text ? { type: "send", text, enter: action.enter !== false } : undefined;
    }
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
