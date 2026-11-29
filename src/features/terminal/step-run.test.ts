import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SnippetStep } from "@/lib/ipc/snippets";
import { createOutputWatch, startStepRun, type StepTerminal } from "./step-run";

beforeEach(() => { vi.useFakeTimers({ now: 1_000 }); });
afterEach(() => { vi.useRealTimers(); });

type Command = { startedAt: number; endedAt?: number; exitCode?: number };

/** A Terminal that records what is typed and lets the test play its output and commands. */
function fakeTerminal({ bracketed = false, output = true, commands = true } = {}) {
  const written: string[] = [];
  const listeners = new Set<(text: string) => void>();
  const commandListeners = new Set<() => void>();
  let list: Command[] = [];
  let live = true;
  const terminal: StepTerminal = {
    live: () => live,
    bracketedPaste: () => bracketed,
    write: async (data) => { written.push(data); },
    ...(output ? {
      watchOutput(listener: (text: string) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } : {}),
    ...(commands ? {
      commands: {
        read: () => list,
        subscribe(changed: () => void) {
          commandListeners.add(changed);
          return () => commandListeners.delete(changed);
        },
      },
    } : {}),
  };
  return {
    terminal,
    written,
    print: (text: string) => listeners.forEach((listener) => listener(text)),
    setCommands(next: Command[]) {
      list = next;
      commandListeners.forEach((changed) => changed());
    },
    close: () => { live = false; },
    watching: () => listeners.size,
  };
}

const noQuestions = () => Promise.resolve(null);

it("quotes a text answer like a Snippet variable, and types a secret answer as it is", async () => {
  const fake = fakeTerminal();
  const run = startStepRun({
    steps: [
      { type: "ask", question: "Folder?", answer: "text" },
      { type: "ask", question: "Plain?", answer: "text" },
      { type: "ask", question: "Password?", answer: "secret" },
    ],
    terminal: { ...fake.terminal, shell: "posix" },
    ask: vi.fn().mockResolvedValueOnce("my dir").mockResolvedValueOnce("yes").mockResolvedValueOnce("p'w d"),
  });
  await expect(run.done).resolves.toEqual({ end: "finished" });
  expect(fake.written).toEqual(["'my dir'\r", "yes\r", "p'w d\r"]);
});

it("types text with or without Enter in the Terminal's paste mode, and presses keys", async () => {
  const fake = fakeTerminal({ bracketed: true });
  const steps: SnippetStep[] = [
    { type: "text", text: "cd /srv", enter: true },
    { type: "text", text: "ls -l", enter: false },
    { type: "key", key: "tab" },
    { type: "key", key: "ctrlC" },
    { type: "key", key: "up" },
    { type: "text", text: "", enter: true },
  ];
  const onStep = vi.fn();
  const run = startStepRun({ steps, terminal: fake.terminal, ask: noQuestions, onStep });
  await expect(run.done).resolves.toEqual({ end: "finished" });
  expect(fake.written).toEqual(["\x1b[200~cd /srv\x1b[201~\r", "\x1b[200~ls -l\x1b[201~", "\t", "\x03", "\x1b[A", "\r"]);
  expect(onStep.mock.calls.map(([index]) => index)).toEqual([0, 1, 2, 3, 4, 5]);
  expect(fake.watching()).toBe(0);
});

it("waits for text in the output that arrives after the last thing it typed, escape sequences left out", async () => {
  const fake = fakeTerminal();
  const run = startStepRun({
    steps: [
      { type: "text", text: "sudo -v", enter: true },
      { type: "waitOutput", text: "password for", timeoutSeconds: 5 },
      { type: "text", text: "next", enter: true },
    ],
    terminal: fake.terminal,
    ask: noQuestions,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(fake.written).toEqual(["sudo -v\r"]);
  fake.print("sudo -v\r\n[sudo] \x1b[1mpass");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(fake.written).toHaveLength(1);
  fake.print("word\x1b[0m for tester: ");
  await expect(run.done).resolves.toEqual({ end: "finished" });
  expect(fake.written).toEqual(["sudo -v\r", "next\r"]);
});

it("finds text printed while the step that typed was still being sent, but not text from before it", async () => {
  const fake = fakeTerminal();
  fake.terminal.write = async (data) => {
    fake.written.push(data);
    fake.print("READY\n");
  };
  const run = startStepRun({
    steps: [{ type: "key", key: "enter" }, { type: "waitOutput", text: "READY", timeoutSeconds: 1 }],
    terminal: fake.terminal,
    ask: noQuestions,
  });
  await expect(run.done).resolves.toEqual({ end: "finished" });

  const stale = fakeTerminal();
  const late = startStepRun({
    steps: [{ type: "waitOutput", text: "READY", timeoutSeconds: 1 }, { type: "key", key: "enter" }],
    terminal: stale.terminal,
    ask: noQuestions,
  });
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(late.done).resolves.toEqual({ end: "timedOut", step: 0 });
  expect(stale.written).toEqual([]);
});

it("each wait looks after the output the previous wait matched", async () => {
  const fake = fakeTerminal();
  const run = startStepRun({
    steps: [
      { type: "waitOutput", text: "$ ", timeoutSeconds: 2 },
      { type: "waitOutput", text: "$ ", timeoutSeconds: 2 },
      { type: "key", key: "enter" },
    ],
    terminal: fake.terminal,
    ask: noQuestions,
  });
  await vi.advanceTimersByTimeAsync(0);
  fake.print("one $ two");
  await vi.advanceTimersByTimeAsync(0);
  expect(fake.written).toEqual([]);
  fake.print(" $ ");
  await expect(run.done).resolves.toEqual({ end: "finished" });
});

it("times out a wait and types nothing after it", async () => {
  const fake = fakeTerminal();
  const run = startStepRun({
    steps: [
      { type: "text", text: "make", enter: true },
      { type: "waitOutput", text: "done", timeoutSeconds: 3 },
      { type: "text", text: "never", enter: true },
    ],
    terminal: fake.terminal,
    ask: noQuestions,
  });
  await vi.advanceTimersByTimeAsync(2_999);
  fake.print("still building");
  await vi.advanceTimersByTimeAsync(1);
  await expect(run.done).resolves.toEqual({ end: "timedOut", step: 1 });
  expect(fake.written).toEqual(["make\r"]);
});

it("waits for the command it typed to finish, and stops when it failed", async () => {
  const fake = fakeTerminal();
  fake.setCommands([{ startedAt: 500, endedAt: 600, exitCode: 0 }]);
  const run = startStepRun({
    steps: [
      { type: "text", text: "make", enter: true },
      { type: "waitCommand", timeoutSeconds: 60 },
      { type: "text", text: "make install", enter: true },
      { type: "waitCommand", timeoutSeconds: 60 },
      { type: "text", text: "never", enter: true },
    ],
    terminal: fake.terminal,
    ask: noQuestions,
  });
  await vi.advanceTimersByTimeAsync(10);
  // The command from before the run has finished; the one typed has not started yet.
  expect(fake.written).toEqual(["make\r"]);
  fake.setCommands([{ startedAt: 500, endedAt: 600, exitCode: 0 }, { startedAt: Date.now() }]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(fake.written).toEqual(["make\r"]);
  fake.setCommands([{ startedAt: 500, endedAt: 600, exitCode: 0 }, { startedAt: 1_010, endedAt: Date.now(), exitCode: 0 }]);
  await vi.advanceTimersByTimeAsync(10);
  expect(fake.written).toEqual(["make\r", "make install\r"]);
  fake.setCommands([{ startedAt: Date.now(), endedAt: Date.now() + 1, exitCode: 2 }]);
  await expect(run.done).resolves.toEqual({ end: "failed", step: 3, exitCode: 2 });
  expect(fake.written).toHaveLength(2);
});

it("a first wait for a command goes on at once when the shell is at its prompt", async () => {
  const fake = fakeTerminal();
  fake.setCommands([{ startedAt: 500, endedAt: 600, exitCode: 1 }]);
  const run = startStepRun({
    steps: [{ type: "waitCommand", timeoutSeconds: 5 }, { type: "key", key: "enter" }],
    terminal: fake.terminal,
    ask: noQuestions,
  });
  await expect(run.done).resolves.toEqual({ end: "finished" });
  expect(fake.written).toEqual(["\r"]);
});

it("cannot wait for what the Terminal does not report", async () => {
  const fake = fakeTerminal({ output: false, commands: false });
  const output = startStepRun({
    steps: [{ type: "waitOutput", text: "$", timeoutSeconds: 5 }],
    terminal: fake.terminal,
    ask: noQuestions,
  });
  await expect(output.done).resolves.toEqual({ end: "unavailable", step: 0 });
  const command = startStepRun({
    steps: [{ type: "key", key: "enter" }, { type: "waitCommand", timeoutSeconds: 5 }],
    terminal: fake.terminal,
    ask: noQuestions,
  });
  await expect(command.done).resolves.toEqual({ end: "unavailable", step: 1 });
  expect(fake.written).toEqual(["\r"]);
});

it("asks the user, types an answer with Enter, continues on a plain question and stops on none", async () => {
  const fake = fakeTerminal();
  const ask = vi.fn()
    .mockResolvedValueOnce("hunter2")
    .mockResolvedValueOnce("")
    .mockResolvedValueOnce(null);
  const run = startStepRun({
    steps: [
      { type: "ask", question: "Password?", answer: "secret" },
      { type: "ask", question: "Go on?", answer: "none" },
      { type: "text", text: "uptime", enter: true },
      { type: "ask", question: "Again?", answer: "none" },
      { type: "text", text: "never", enter: true },
    ],
    terminal: fake.terminal,
    ask,
  });
  await expect(run.done).resolves.toEqual({ end: "cancelled", step: 3 });
  expect(ask.mock.calls.map(([step, index]) => [step.question, index])).toEqual([["Password?", 0], ["Go on?", 1], ["Again?", 3]]);
  expect(fake.written).toEqual(["hunter2\r", "uptime\r"]);
});

it("cancels while it waits or asks, and types nothing more", async () => {
  const fake = fakeTerminal();
  const waiting = startStepRun({
    steps: [{ type: "waitOutput", text: "$", timeoutSeconds: 60 }, { type: "key", key: "enter" }],
    terminal: fake.terminal,
    ask: noQuestions,
  });
  await vi.advanceTimersByTimeAsync(100);
  waiting.cancel();
  await expect(waiting.done).resolves.toEqual({ end: "cancelled", step: 0 });

  let answered = false;
  const asking = startStepRun({
    steps: [{ type: "ask", question: "?", answer: "text" }, { type: "key", key: "enter" }],
    terminal: fake.terminal,
    ask: (_step, _index, signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => { answered = true; resolve("late"); });
    }),
  });
  await vi.advanceTimersByTimeAsync(100);
  asking.cancel();
  await expect(asking.done).resolves.toEqual({ end: "cancelled", step: 0 });
  expect(answered).toBe(true);
  expect(fake.written).toEqual([]);
  expect(fake.watching()).toBe(0);
});

it("cancelled before its first step, it types nothing", async () => {
  const fake = fakeTerminal();
  const run = startStepRun({ steps: [{ type: "key", key: "enter" }], terminal: fake.terminal, ask: noQuestions });
  run.cancel();
  await expect(run.done).resolves.toEqual({ end: "cancelled", step: 0 });
  expect(fake.written).toEqual([]);
});

it("stops for good once the Terminal goes, also in the middle of a wait or a question", async () => {
  const fake = fakeTerminal();
  const waiting = startStepRun({
    steps: [{ type: "key", key: "enter" }, { type: "waitOutput", text: "$", timeoutSeconds: 60 }, { type: "key", key: "enter" }],
    terminal: fake.terminal,
    ask: noQuestions,
  });
  await vi.advanceTimersByTimeAsync(100);
  fake.close();
  await vi.advanceTimersByTimeAsync(500);
  await expect(waiting.done).resolves.toEqual({ end: "closed", step: 1 });
  expect(fake.written).toEqual(["\r"]);

  const asking = fakeTerminal();
  const ask = startStepRun({
    steps: [{ type: "ask", question: "?", answer: "none" }, { type: "key", key: "enter" }],
    terminal: asking.terminal,
    ask: () => new Promise(() => {}),
  });
  await vi.advanceTimersByTimeAsync(100);
  asking.close();
  await vi.advanceTimersByTimeAsync(500);
  await expect(ask.done).resolves.toEqual({ end: "closed", step: 0 });

  const refusing = fakeTerminal();
  refusing.terminal.write = () => Promise.reject(new Error("gone"));
  const write = startStepRun({ steps: [{ type: "key", key: "enter" }, { type: "key", key: "tab" }], terminal: refusing.terminal, ask: noQuestions });
  await expect(write.done).resolves.toEqual({ end: "closed", step: 0 });
});

it("decodes output only while a step listens, across split characters", () => {
  const watch = createOutputWatch();
  const heard: string[] = [];
  const bytes = new TextEncoder().encode("密码:");
  watch.feed(bytes.slice(0, 2));
  const stop = watch.watch((text) => heard.push(text));
  watch.feed(bytes.slice(0, 2));
  watch.feed(bytes.slice(2));
  stop();
  watch.feed(bytes);
  expect(heard.join("")).toBe("密码:");
});
