/**
 * Step run: types a multi-step Snippet into one Terminal, step after step: text, a key, waiting for
 * output or for the command typed to finish, or a question to the user. It knows no xterm; the
 * Terminal is a `StepTerminal`.
 */
import { insertValue, type SnippetShell } from "@/features/snippets/snippet-escape";
import type { SnippetKey, SnippetStep } from "@/lib/ipc/snippets";
import type { CommandMark } from "./command-marks";
import { terminalPasteInput } from "./terminal-input";

export interface StepTerminal {
  /** False for good once the Terminal closed, its shell went (a reconnect is a new one) or it takes no input. */
  live(): boolean;
  bracketedPaste(): boolean;
  /** The shell it runs, which a text answer is quoted for; `unknown` when missing. */
  shell?: SnippetShell;
  /** Types `data` as it is. A rejection ends the run. */
  write(data: string): Promise<void>;
  /** Hears its output from now on, as text with escape sequences; missing when it cannot. */
  watchOutput?(listener: (text: string) => void): () => void;
  /** Its Command marks; missing when it has none (no Shell integration). */
  commands?: {
    read(): readonly Pick<CommandMark, "startedAt" | "endedAt" | "exitCode">[];
    subscribe(changed: () => void): () => void;
  };
}

export type AskStep = Extract<SnippetStep, { type: "ask" }>;

/** How a run ended; `step` is the 0-based step it stopped at. */
export type StepRunResult =
  | { end: "finished" }
  /** Cancelled, or the user stopped it at a question. */
  | { end: "cancelled"; step: number }
  /** The Terminal closed, dropped its Connection or stopped taking input. */
  | { end: "closed"; step: number }
  | { end: "timedOut"; step: number }
  /** The command a wait waited for failed. */
  | { end: "failed"; step: number; exitCode: number }
  /** The Terminal does not report what the step waits for. */
  | { end: "unavailable"; step: number };

export const snippetKeyInput: Record<SnippetKey, string> = {
  enter: "\r",
  tab: "\t",
  escape: "\x1b",
  backspace: "\x7f",
  space: " ",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  ctrlC: "\x03",
  ctrlD: "\x04",
  ctrlZ: "\x1a",
  ctrlL: "\x0c",
};

/** How often a wait or a question checks the Terminal is still there. */
const LIVENESS_MS = 250;
/** Output kept for the next wait, in characters. */
const OUTPUT_WINDOW = 16_384;

const escapes = new RegExp([
  // OSC, DCS, APC and PM strings, ended by BEL or ST
  String.raw`\x1b[\]P_^][^\x07\x1b]*(?:\x07|\x1b\\)`,
  // CSI sequences
  String.raw`\x1b\[[0-?]*[ -/]*[@-~]`,
  // Other two- and three-byte escapes (excluding CSI/OSC/DCS/APC/PM introducers when bare)
  String.raw`\x1b(?:[ -/]+[0-~]|(?![\[\]P_^])[0-~])`,
].join("|"), "g");

/** An incomplete escape sequence at the tail of a chunk, held back until the next chunk finishes it. */
const trailingIncompleteEscape = new RegExp(String.raw`\x1b(?:\[[0-?]*[ -/]*|[\]P_^][^\x07\x1b]*\x1b?|[ -/]*)?$`);

function splitIncompleteEscape(text: string): { complete: string; pending: string } {
  const esc = text.lastIndexOf("\x1b");
  if (esc === -1) return { complete: text, pending: "" };
  const tail = text.slice(esc);
  // If `tail` already contains a full escape sequence starting at 0, nothing is pending.
  escapes.lastIndex = 0;
  const m = escapes.exec(tail);
  if (m && m.index === 0) return { complete: text, pending: "" };
  if (trailingIncompleteEscape.test(tail)) {
    return { complete: text.slice(0, esc), pending: tail };
  }
  return { complete: text, pending: "" };
}

/** Output as the screen shows its text: escape sequences, carriage returns and other controls left out. */
export function plainOutput(text: string): string {
  return text.replace(escapes, "").replace(/[^\P{Cc}\n\t]/gu, "");
}

type Outcome = "go" | Exclude<StepRunResult, { end: "finished" | "failed" }>["end"] | { failed: number };

/**
 * Runs `steps` in `terminal`. `ask` shows a question and resolves with the answer (`""` for one that
 * takes none) or null to stop; its signal aborts when the run ends without it.
 */
export function startStepRun({ steps, terminal, ask, onStep }: {
  steps: readonly SnippetStep[];
  terminal: StepTerminal;
  ask(step: AskStep, index: number, signal: AbortSignal): Promise<string | null>;
  /** Called as each step starts. */
  onStep?(index: number): void;
}): { cancel(): void; done: Promise<StepRunResult> } {
  const abort = new AbortController();
  /** Output since the last thing typed, or since the last match. */
  let output = "";
  /** When the run last typed something. */
  let typedAt: number | undefined;
  const stopWatching = terminal.watchOutput?.((text) => {
    output = (output + text).slice(-OUTPUT_WINDOW);
  });

  const type = async (data: string): Promise<boolean> => {
    output = "";
    typedAt = Date.now();
    try {
      await terminal.write(data);
      return true;
    } catch {
      return false;
    }
  };

  /** Waits until `check` says how to go on, re-checking on `subscribe`'s calls, the timeout and cancel. */
  const until = (check: () => Outcome | null, subscribe: (changed: () => void) => () => void, timeoutMs?: number) =>
    new Promise<Outcome>((resolve) => {
      const cleanups: (() => void)[] = [];
      const finish = (outcome: Outcome) => {
        cleanups.forEach((cleanup) => cleanup());
        resolve(outcome);
      };
      const look = () => {
        if (abort.signal.aborted) return finish("cancelled");
        if (!terminal.live()) return finish("closed");
        const outcome = check();
        if (outcome) finish(outcome);
      };
      const onAbort = () => finish("cancelled");
      abort.signal.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => abort.signal.removeEventListener("abort", onAbort));
      const liveness = setInterval(look, LIVENESS_MS);
      cleanups.push(() => clearInterval(liveness));
      if (timeoutMs !== undefined) {
        const timer = setTimeout(() => finish("timedOut"), timeoutMs);
        cleanups.push(() => clearTimeout(timer));
      }
      cleanups.push(subscribe(look));
      look();
    });

  const waitOutput = (text: string, timeoutMs: number, watch: NonNullable<StepTerminal["watchOutput"]>) =>
    until(() => {
      const { complete, pending } = splitIncompleteEscape(output);
      const plain = plainOutput(complete);
      const at = plain.indexOf(text);
      if (at === -1) return null;
      // Keep what follows the match plus any trailing incomplete escape sequence for the next wait.
      output = plain.slice(at + text.length) + pending;
      return "go";
    }, (changed) => watch(() => queueMicrotask(changed)), timeoutMs);

  const waitCommand = (timeoutMs: number, commands: NonNullable<StepTerminal["commands"]>) => {
    const since = typedAt;
    return until(() => {
      const newest = commands.read().at(-1);
      if (since === undefined) return !newest || newest.endedAt !== undefined ? "go" : null;
      if (!newest || newest.startedAt < since || newest.endedAt === undefined) return null;
      return newest.exitCode !== undefined && newest.exitCode !== 0 ? { failed: newest.exitCode } : "go";
    }, commands.subscribe, timeoutMs);
  };

  const question = async (step: AskStep, index: number): Promise<Outcome> => {
    const ended = new AbortController();
    // Not yet answered, or the answer: null stops the run.
    let answer: string | null | undefined;
    const answered = ask(step, index, ended.signal).then((value) => { answer = value; });
    const outcome = await until(() => answer === undefined ? null : "go", (changed) => {
      void answered.then(changed);
      return () => {};
    });
    ended.abort();
    if (outcome !== "go") return outcome;
    if (answer === null || answer === undefined) return "cancelled";
    if (step.answer === "none") return "go";
    // A text answer is quoted like a `${name}` value; a secret goes to a password prompt as it is.
    const typed = step.answer === "text" ? insertValue(answer, terminal.shell ?? "unknown", "bare") : answer;
    if (typed === null) return "cancelled";
    return await type(terminalPasteInput(typed, terminal.bracketedPaste(), true)) ? "go" : "closed";
  };

  const runStep = async (step: SnippetStep, index: number): Promise<Outcome> => {
    switch (step.type) {
      case "text": {
        const data = terminalPasteInput(step.text, terminal.bracketedPaste(), step.enter);
        return data === "" || await type(data) ? "go" : "closed";
      }
      case "key":
        return await type(snippetKeyInput[step.key]) ? "go" : "closed";
      case "waitOutput":
        return terminal.watchOutput ? waitOutput(step.text, step.timeoutSeconds * 1000, terminal.watchOutput) : "unavailable";
      case "waitCommand":
        return terminal.commands ? waitCommand(step.timeoutSeconds * 1000, terminal.commands) : "unavailable";
      case "ask":
        return question(step, index);
    }
  };

  const run = async (): Promise<StepRunResult> => {
    // Let the caller see the handle (and cancel) before the first step.
    await Promise.resolve();
    for (const [index, step] of steps.entries()) {
      if (abort.signal.aborted) return { end: "cancelled", step: index };
      if (!terminal.live()) return { end: "closed", step: index };
      onStep?.(index);
      const outcome = await runStep(step, index);
      if (outcome === "go") continue;
      if (typeof outcome === "object") return { end: "failed", step: index, exitCode: outcome.failed };
      return { end: outcome, step: index };
    }
    return { end: "finished" };
  };

  const done = run().finally(() => stopWatching?.());
  return { cancel: () => abort.abort(), done };
}

/** A Terminal's output for `StepTerminal.watchOutput`: decoded only while someone listens. */
export function createOutputWatch() {
  const listeners = new Set<(text: string) => void>();
  let decoder = new TextDecoder();
  return {
    watch(listener: (text: string) => void): () => void {
      if (listeners.size === 0) decoder = new TextDecoder();
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** Called with each chunk of output on its way to the screen. */
    feed(data: Uint8Array) {
      if (listeners.size === 0) return;
      const text = decoder.decode(data, { stream: true });
      if (text) listeners.forEach((listener) => listener(text));
    },
  };
}
