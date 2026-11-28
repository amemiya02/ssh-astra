import { MAX_STEP_TIMEOUT_SECONDS, type SnippetDraft, type SnippetStep } from "@/lib/ipc/snippets";
import type { SnippetShell } from "./snippet-escape";
import { parseSnippet, type ContextVariable, type SecretRange, type SnippetContext, type SnippetField } from "./snippet-template";

/** A Snippet's steps: its own, or its command as one text step. */
export function snippetSteps(snippet: SnippetDraft): readonly SnippetStep[] {
  return snippet.steps?.length ? snippet.steps : [{ type: "text", text: snippet.command, enter: snippet.sendEnter }];
}

export function isMultiStep(snippet: SnippetDraft): boolean {
  return (snippet.steps?.length ?? 0) > 0;
}

/**
 * Whether a run on several Hosts (which types no keys and reads no Terminal) can take the Snippet:
 * only a single command can.
 */
export function canRunOnSeveralHosts(snippet: SnippetDraft): boolean {
  return !isMultiStep(snippet);
}

/** A new step of each type, as the editor adds it. */
export const newStep: { [T in SnippetStep["type"]]: Extract<SnippetStep, { type: T }> } = {
  text: { type: "text", text: "", enter: true },
  key: { type: "key", key: "enter" },
  waitOutput: { type: "waitOutput", text: "", timeoutSeconds: 30 },
  waitCommand: { type: "waitCommand", timeoutSeconds: 300 },
  ask: { type: "ask", question: "", answer: "none" },
};

/** Whether the core saves the step (the same rules as `SnippetStep::is_complete`). */
export function stepComplete(step: SnippetStep): boolean {
  const timeout = (seconds: number) => Number.isInteger(seconds) && seconds >= 1 && seconds <= MAX_STEP_TIMEOUT_SECONDS;
  switch (step.type) {
    case "text": return step.enter || step.text.trim() !== "";
    case "key": return true;
    case "waitOutput": return step.text !== "" && timeout(step.timeoutSeconds);
    case "waitCommand": return timeout(step.timeoutSeconds);
    case "ask": return step.question.trim() !== "";
  }
}

/** The draft as saved: one text step is a plain command (the core does the same). */
export function collapseSteps<T extends SnippetDraft>(draft: T): T {
  const steps = draft.steps ?? [];
  const [only] = steps;
  if (steps.length === 1 && only?.type === "text") return { ...draft, command: only.text, sendEnter: only.enter, steps: [] };
  return steps.length > 0 ? { ...draft, command: "" } : draft;
}

export type StepsExpansion = { text: string; secrets: SecretRange[]; steps: SnippetStep[] };

/**
 * Parses every text step's template. A variable used in several steps is asked for once; waits and
 * questions are literal. `text` joins the expanded text steps, one per line, for the questions about
 * dangerous commands, which must see every step before the first is typed.
 */
export function parseSteps(steps: readonly SnippetStep[]) {
  // Declarations count across steps as in one text: the first with a default, choices or `*` wins.
  const shared = parseSnippet(steps.flatMap((step) => step.type === "text" ? [step.text] : []).join("\n")).variables;
  const templates = steps.map((step) => step.type === "text" ? parseSnippet(step.text, shared) : undefined);
  const parsed = templates.filter((template) => template !== undefined);
  return {
    uses: (name: ContextVariable) => parsed.some((template) => template.uses(name)),
    fields(supplied: SnippetContext): SnippetField[] {
      const seen = new Map<string, SnippetField>();
      for (const template of parsed) {
        for (const field of template.fields(supplied)) if (!seen.has(field.name)) seen.set(field.name, field);
      }
      return [...seen.values()];
    },
    expand(values: ReadonlyMap<string, string>, options: { shell: SnippetShell; context: SnippetContext }):
      StepsExpansion | { missing: string[] } | { unsafe: string[] } {
      const missing = new Set<string>();
      const unsafe = new Set<string>();
      const texts: string[] = [];
      const secrets: SecretRange[] = [];
      const expanded = steps.map((step, index): SnippetStep => {
        const template = templates[index];
        if (step.type !== "text" || !template) return step;
        const result = template.expand(values, options);
        if ("missing" in result) result.missing.forEach((name) => missing.add(name));
        if ("unsafe" in result) result.unsafe.forEach((name) => unsafe.add(name));
        if (!("text" in result)) return step;
        const offset = texts.reduce((length, text) => length + text.length + 1, 0);
        secrets.push(...result.secrets.map(([start, end]): SecretRange => [start + offset, end + offset]));
        texts.push(result.text);
        return { ...step, text: result.text };
      });
      if (missing.size > 0) return { missing: [...missing] };
      if (unsafe.size > 0) return { unsafe: [...unsafe] };
      return { text: texts.join("\n"), secrets, steps: expanded };
    },
  };
}
