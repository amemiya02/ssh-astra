import { useSyncExternalStore } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { showToast } from "@/features/toasts/toastStore";
import type { Broadcast } from "@/features/workspace/broadcast";
import { movingSourcePane } from "@/features/workspace/tab-window-move";
import type { AskAnswer, SnippetStep } from "@/lib/ipc/snippets";
import { defineSection } from "@/lib/storage";
import { browseModes as windowBrowseModes } from "./browse-mode";
import { commandOutlines } from "./command-outline";
import { snippetShell } from "@/features/snippets/snippet-escape";
import { startStepRun, type StepRunResult, type StepTerminal } from "./step-run";
import { terminalPasteInput } from "./terminal-input";
import {
  startTimedSend, timedSendLines, TIMED_SEND_MAX_INTERVAL_MS, TIMED_SEND_MIN_INTERVAL_MS,
  type TimedSendResult, type TimedSendTarget,
} from "./timed-send";

export interface TimedSendRun {
  id: number;
  paneIds: readonly string[];
  /** Lines sent, or for a Snippet the steps done. */
  sent: number;
  total: number;
  cancel(): void;
  /** A multi-step Snippet's run: the step running and the question waiting for an answer. */
  snippet?: {
    name: string;
    step: SnippetStep;
    question?: { text: string; answer: AskAnswer; reply(answer: string | null): void };
  };
}

export interface TimedSendHandle {
  cancel(): void;
  done: Promise<TimedSendResult>;
}

/**
 * The timed sends running in a Window. `start` is the one way to send a text line by line into
 * Terminals: each line goes to a pane's own live shell, never through Broadcast, and a pane drops
 * out for good once it closes, its Connection drops, it moves to another Window or Browse mode is on.
 */
export function createTimedSends({ browseModes, moving }: {
  browseModes: Pick<typeof windowBrowseModes, "isOn">;
  moving(paneId: string): boolean;
}) {
  const store = createStore<{ runs: readonly TimedSendRun[] }>(() => ({ runs: [] }));
  let nextId = 1;
  const update = (id: number, change: (run: TimedSendRun) => TimedSendRun | null) => store.setState(({ runs }) => ({
    runs: runs.flatMap((run) => {
      if (run.id !== id) return [run];
      const changed = change(run);
      return changed ? [changed] : [];
    }),
  }));

  return {
    store,
    /** The run typing into `paneId`, if any. */
    runFor: (paneId: string) => store.getState().runs.find((run) => run.paneIds.includes(paneId)),
    /**
     * Starts sending `text` line by line, `intervalMs` apart. Returns null when no pane takes input
     * or the text has no line. The caller has already asked about dangerous commands.
     */
    start({ broadcast, paneIds, text, intervalMs }: {
      broadcast: Broadcast;
      paneIds: readonly string[];
      text: string;
      intervalMs: number;
    }): TimedSendHandle | null {
      const lines = timedSendLines(text);
      const takesInput = (paneId: string) => !browseModes.isOn(paneId) && !moving(paneId);
      const targets = paneIds.flatMap((paneId): TimedSendTarget[] => {
        const shell = takesInput(paneId) ? broadcast.inputTarget(paneId) : undefined;
        return shell ? [{
          id: paneId,
          live: () => shell.live() && takesInput(paneId),
          write: (line) => shell.write(terminalPasteInput(line, shell.bracketedPaste(), true)),
        }] : [];
      });
      if (lines.length === 0 || targets.length === 0) return null;
      const id = nextId++;
      const send = startTimedSend({
        lines,
        intervalMs: Math.min(TIMED_SEND_MAX_INTERVAL_MS, Math.max(TIMED_SEND_MIN_INTERVAL_MS, intervalMs)),
        targets,
        onProgress: ({ sent }) => update(id, (run) => ({ ...run, sent })),
      });
      store.setState(({ runs }) => ({
        runs: [...runs, { id, paneIds: targets.map((target) => target.id), sent: 0, total: lines.length, cancel: send.cancel }],
      }));
      const done = send.done.then((result) => {
        update(id, () => null);
        return result;
      });
      return { cancel: send.cancel, done };
    },
    /**
     * Starts a multi-step Snippet in `paneId`'s own shell (never through Broadcast), with the same
     * rules for when it stops. Returns null when the pane takes no input or there is no step. The
     * caller has already asked about dangerous commands in every step.
     */
    startSteps({ broadcast, paneId, name, steps }: {
      broadcast: Broadcast;
      paneId: string;
      name: string;
      steps: readonly SnippetStep[];
    }): { cancel(): void; done: Promise<StepRunResult> } | null {
      const takesInput = () => !browseModes.isOn(paneId) && !moving(paneId);
      const shell = takesInput() ? broadcast.inputTarget(paneId) : undefined;
      if (!shell || steps.length === 0) return null;
      const outline = commandOutlines.get(paneId);
      const terminal: StepTerminal = {
        live: () => shell.live() && takesInput(),
        bracketedPaste: shell.bracketedPaste,
        shell: snippetShell(shell.details.shell),
        write: shell.write,
        watchOutput: shell.details.watchOutput,
        commands: outline && { read: () => outline.marks.commands(), subscribe: (changed) => outline.marks.subscribe(changed) },
      };
      const id = nextId++;
      const snippet = (index: number, question?: NonNullable<TimedSendRun["snippet"]>["question"]) =>
        update(id, (run) => ({ ...run, sent: index, snippet: { name, step: steps[index]!, ...(question ? { question } : {}) } }));
      const run = startStepRun({
        steps,
        terminal,
        onStep: (index) => snippet(index),
        ask: (step, index, signal) => new Promise((resolve) => {
          const reply = (answer: string | null) => {
            snippet(index);
            resolve(answer);
          };
          snippet(index, { text: step.question, answer: step.answer, reply });
          signal.addEventListener("abort", () => resolve(null), { once: true });
        }),
      });
      store.setState(({ runs }) => ({
        runs: [...runs, { id, paneIds: [paneId], sent: 0, total: steps.length, cancel: run.cancel, snippet: { name, step: steps[0]! } }],
      }));
      const done = run.done.then((result) => {
        update(id, () => null);
        return result;
      });
      return { cancel: run.cancel, done };
    },
  };
}

/** One per Window. */
export const timedSends = createTimedSends({ browseModes: windowBrowseModes, moving: movingSourcePane });

/** Starts a timed send in this Window and tells the user when its Terminals went before the end. */
export function startTimedSendRun(options: Parameters<typeof timedSends.start>[0]): TimedSendHandle | null {
  const run = timedSends.start(options);
  void run?.done.then(({ end, sent, total }) => {
    if (end === "targetsClosed") showToast((t) => t("terminal.timedSend.stopped", { sent, total }), "error");
  });
  return run;
}

/** Starts a multi-step Snippet in this Window and tells the user why it stopped before its end. */
export function startSnippetStepRun(options: Parameters<typeof timedSends.startSteps>[0]) {
  const run = timedSends.startSteps(options);
  const { name, steps } = options;
  void run?.done.then((result) => {
    if (result.end === "finished" || result.end === "cancelled") return;
    const step = result.step + 1;
    const stopped = steps[result.step];
    showToast((t) => {
      switch (result.end) {
        case "closed": return t("snippets.steps.stopped.closed", { name, step });
        case "failed": return t("snippets.steps.stopped.failed", { name, step, code: result.exitCode });
        case "timedOut": return t("snippets.steps.stopped.timedOut", {
          name, step, seconds: stopped && "timeoutSeconds" in stopped ? stopped.timeoutSeconds : 0,
        });
        case "unavailable": return t(stopped?.type === "waitCommand"
          ? "snippets.steps.stopped.noCommands" : "snippets.steps.stopped.noOutput", { name, step });
      }
    }, "error");
  });
  return run;
}

export function useTimedSendRun(paneId: string | undefined): TimedSendRun | undefined {
  return useStore(timedSends.store, ({ runs }) => paneId === undefined ? undefined : runs.find((run) => run.paneIds.includes(paneId)));
}

function parseInterval(raw: unknown): { intervalMs: number } {
  const value = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>).intervalMs : undefined;
  return {
    intervalMs: typeof value === "number" && Number.isInteger(value) && value >= TIMED_SEND_MIN_INTERVAL_MS && value <= TIMED_SEND_MAX_INTERVAL_MS
      ? value : 500,
  };
}

/** The interval last used. */
export const timedSendSetting = defineSection("timedSend", { intervalMs: 500 }, parseInterval);

export interface TimedSendRequest {
  /** The Terminal it was opened from. */
  paneId: string;
  /** Prefilled text, e.g. the Terminal's selection. */
  text: string;
}

/** The Window's request to show the dialog: the Terminal menu and the palette open it. */
export const timedSendRequests = createStore<{ request: TimedSendRequest | null }>(() => ({ request: null }));
export const requestTimedSend = (request: TimedSendRequest) => timedSendRequests.setState({ request });

const noSubscription = () => () => {};

/** Whether the pane's shell takes input now (it is live and registered with the Window). */
export function useTakesInput(broadcast: Broadcast | undefined, paneId: string | undefined): boolean {
  return useSyncExternalStore(broadcast?.store.subscribe ?? noSubscription,
    () => !!broadcast && paneId !== undefined && broadcast.store.getState().writers.has(paneId));
}
