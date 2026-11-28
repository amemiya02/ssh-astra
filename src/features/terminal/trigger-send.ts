import { createStore } from "zustand/vanilla";
import { defineSection, getSetting, setSetting } from "@/lib/storage";
import { terminalPasteInput } from "./terminal-input";
import { triggerSetting, type Trigger, type TriggerAction } from "./triggers";

type SendAction = Extract<TriggerAction, { type: "send" }>;

/** Words of a line that asks for a password, passphrase or one-time code: a send Trigger never answers one. */
const secretPrompt = /\b(?:pass(?:word|phrase|code)|pin|otp|one[- ]time|verification code|2fa|mfa)\b|密码|密碼|口令|验证码|驗證碼|パスワード|暗証/iu;

export function looksLikeSecretPrompt(line: string): boolean {
  return secretPrompt.test(line);
}

/**
 * The input a send Trigger types. At a shell prompt it starts with a space, which keeps it out of
 * Command history (and the shell's own history where it ignores such lines); a program reading the
 * line (a yes/no question) gets the text as it is.
 */
export function triggerSendInput(
  { text, enter }: Pick<SendAction, "text" | "enter">,
  { bracketed, atShellPrompt }: { bracketed: boolean; atShellPrompt: boolean },
): string {
  return terminalPasteInput(atShellPrompt ? ` ${text}` : text, bracketed, enter);
}

/** Where a Trigger sends: a saved Host (`host:<id>`) or `local` for every Local terminal. */
export interface TriggerSendTarget {
  key: string;
  /** Shown in the question. */
  label: string;
}

interface Decision {
  triggerId: string;
  target: string;
  /** What the rule was when answered; any later edit asks again. */
  fingerprint: string;
  allowed: boolean;
}

const maxDecisions = 500;

function parseDecisions(raw: unknown): { decisions: Decision[] } {
  const saved = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>).decisions : undefined;
  const decisions: Decision[] = [];
  for (const item of Array.isArray(saved) ? saved : []) {
    if (typeof item !== "object" || item === null) continue;
    const { triggerId, target, fingerprint, allowed } = item as Record<string, unknown>;
    if (typeof triggerId !== "string" || typeof target !== "string" || typeof fingerprint !== "string" || typeof allowed !== "boolean") continue;
    decisions.push({ triggerId, target, fingerprint, allowed });
  }
  return { decisions: decisions.slice(-maxDecisions) };
}

/** Local: answers belong to this computer, so a synced send Trigger asks again here. */
export const triggerApprovalSetting = defineSection("triggerApprovals", { decisions: [] as Decision[] }, parseDecisions);

/** Everything the user can edit except on/off. */
function fingerprint({ name, pattern, kind, scope, action, cooldownSeconds }: Trigger): string {
  return JSON.stringify({ name, pattern, kind, scope, action, cooldownSeconds });
}

export interface TriggerSendQuestion {
  id: number;
  trigger: Trigger;
  target: TriggerSendTarget;
}

interface Pending extends TriggerSendQuestion {
  fingerprint: string;
  waiters: ((allowed: boolean) => void)[];
}

/**
 * Asks before a send Trigger first types into a Host's Terminals (or into Local terminals), and
 * remembers the answer for that Trigger and Host until the Trigger is edited.
 */
export function createTriggerSendApprovals() {
  const store = createStore<{ questions: readonly TriggerSendQuestion[] }>(() => ({ questions: [] }));
  let pending: Pending[] = [];
  let nextId = 1;
  const publish = () => store.setState({ questions: pending.map(({ id, trigger, target }) => ({ id, trigger, target })) });

  return {
    store,
    ask(trigger: Trigger, target: TriggerSendTarget): Promise<boolean> {
      const print = fingerprint(trigger);
      const decided = getSetting(triggerApprovalSetting).decisions.find((decision) =>
        decision.triggerId === trigger.id && decision.target === target.key && decision.fingerprint === print);
      if (decided) return Promise.resolve(decided.allowed);
      return new Promise((resolve) => {
        const open = pending.find((question) =>
          question.trigger.id === trigger.id && question.target.key === target.key && question.fingerprint === print);
        if (open) {
          open.waiters.push(resolve);
          return;
        }
        pending.push({ id: nextId++, trigger, target, fingerprint: print, waiters: [resolve] });
        publish();
      });
    },
    answer(id: number, allowed: boolean) {
      const question = pending.find((item) => item.id === id);
      if (!question) return;
      pending = pending.filter((item) => item !== question);
      const { trigger, target, fingerprint: print } = question;
      const rules = getSetting(triggerSetting).rules;
      const existing = new Set(rules.map((rule) => rule.id));
      const kept = getSetting(triggerApprovalSetting).decisions.filter((decision) =>
        existing.has(decision.triggerId) && !(decision.triggerId === trigger.id && decision.target === target.key));
      setSetting(triggerApprovalSetting, parseDecisions({
        decisions: [...kept, { triggerId: trigger.id, target: target.key, fingerprint: print, allowed }],
      }));
      publish();
      // Edited, turned off or removed meanwhile: the question was about a rule that no longer runs.
      const current = rules.find((rule) => rule.id === trigger.id);
      const unchanged = current !== undefined && current.enabled && fingerprint(current) === print;
      question.waiters.forEach((resolve) => resolve(allowed && unchanged));
    },
  };
}

/** One per Window; `TriggerSendDialog` shows its questions. */
export const triggerSendApprovals = createTriggerSendApprovals();
