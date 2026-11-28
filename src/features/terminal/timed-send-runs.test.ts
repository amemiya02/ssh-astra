import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBroadcast } from "@/features/workspace/broadcast";
import { createBrowseModes } from "./browse-mode";
import { createTimedSends } from "./timed-send-runs";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function setup() {
  const broadcast = createBroadcast();
  const browse = createBrowseModes();
  const sends = createTimedSends({ browseModes: browse, moving: () => false });
  broadcast.updateWorkspace("a", ["tab"], ["a", "b"]);
  const a = vi.fn();
  const b = vi.fn();
  broadcast.register("tab", "a", a, () => true);
  const unregisterB = broadcast.register("tab", "b", b);
  return { broadcast, browse, sends, a, b, unregisterB };
}

it("types each line with Enter in the target's own paste mode, and shows the run on its panes", async () => {
  const { broadcast, sends, a, b } = setup();
  const run = sends.start({ broadcast, paneIds: ["a", "b"], text: "ls\npwd", intervalMs: 200 })!;
  await vi.advanceTimersByTimeAsync(0);
  expect(a).toHaveBeenLastCalledWith("\x1b[200~ls\x1b[201~\r");
  expect(b).toHaveBeenLastCalledWith("ls\r");
  expect(sends.store.getState().runs).toEqual([expect.objectContaining({ paneIds: ["a", "b"], sent: 1, total: 2 })]);
  expect(sends.runFor("b")).toBeDefined();

  await vi.advanceTimersByTimeAsync(200);
  expect(b).toHaveBeenLastCalledWith("pwd\r");
  await expect(run.done).resolves.toMatchObject({ end: "finished", sent: 2 });
  expect(sends.store.getState().runs).toEqual([]);
});

it("never resumes into the shell a reconnect opened", async () => {
  const { broadcast, sends, b, unregisterB } = setup();
  const run = sends.start({ broadcast, paneIds: ["b"], text: "one\ntwo", intervalMs: 100 })!;
  await vi.advanceTimersByTimeAsync(0);
  unregisterB();
  const reconnected = vi.fn();
  broadcast.register("tab", "b", reconnected);
  await vi.advanceTimersByTimeAsync(100);
  expect(b).toHaveBeenCalledOnce();
  expect(reconnected).not.toHaveBeenCalled();
  await expect(run.done).resolves.toMatchObject({ end: "targetsClosed", sent: 1 });
});

it("stops typing into a Terminal once it closes or turns Browse mode on", async () => {
  const { broadcast, browse, sends, a, b } = setup();
  const run = sends.start({ broadcast, paneIds: ["a", "b"], text: "one\ntwo\nthree", intervalMs: 100 })!;
  await vi.advanceTimersByTimeAsync(0);
  browse.set("a", () => {});
  await vi.advanceTimersByTimeAsync(100);
  expect(a).toHaveBeenCalledOnce();
  expect(b).toHaveBeenCalledTimes(2);
  broadcast.updateWorkspace("a", ["tab"], ["a"]);
  await vi.advanceTimersByTimeAsync(100);
  expect(b).toHaveBeenCalledTimes(2);
  await expect(run.done).resolves.toMatchObject({ end: "targetsClosed", sent: 2 });
});

it("starts nothing without a Terminal that takes input", () => {
  const { broadcast, browse, sends } = setup();
  browse.set("a", () => {});
  expect(sends.start({ broadcast, paneIds: ["a", "gone"], text: "ls", intervalMs: 100 })).toBeNull();
  expect(sends.start({ broadcast, paneIds: ["b"], text: "", intervalMs: 100 })).toBeNull();
});

it("cancels from any of its panes", async () => {
  const { broadcast, sends, b } = setup();
  const run = sends.start({ broadcast, paneIds: ["a", "b"], text: "one\ntwo", intervalMs: 100 })!;
  await vi.advanceTimersByTimeAsync(0);
  sends.runFor("b")!.cancel();
  await vi.advanceTimersByTimeAsync(500);
  expect(b).toHaveBeenCalledOnce();
  await expect(run.done).resolves.toMatchObject({ end: "cancelled" });
  expect(sends.runFor("b")).toBeUndefined();
});

it("runs a multi-step Snippet in one Terminal only, showing its step and question on the pane", async () => {
  const { broadcast, sends, a, b } = setup();
  broadcast.toggle("tab", "tab");
  const outputs = new Set<(text: string) => void>();
  const c = vi.fn();
  broadcast.updateWorkspace("c", ["tab"], ["a", "b", "c"]);
  broadcast.register("tab", "c", c, () => false, () => false, {
    watchOutput(listener) {
      outputs.add(listener);
      return () => outputs.delete(listener);
    },
  });
  const run = sends.startSteps({
    broadcast,
    paneId: "c",
    name: "Deploy",
    steps: [
      { type: "text", text: "./deploy", enter: true },
      { type: "waitOutput", text: "Proceed?", timeoutSeconds: 10 },
      { type: "ask", question: "Proceed with the deploy?", answer: "text" },
    ],
  })!;
  await vi.advanceTimersByTimeAsync(0);
  expect(c).toHaveBeenLastCalledWith("./deploy\r");
  expect(a).not.toHaveBeenCalled();
  expect(b).not.toHaveBeenCalled();
  expect(sends.runFor("c")).toMatchObject({ sent: 1, total: 3, snippet: { name: "Deploy", step: { type: "waitOutput" } } });

  outputs.forEach((listener) => listener("Proceed? "));
  await vi.advanceTimersByTimeAsync(0);
  const question = sends.runFor("c")!.snippet!.question!;
  expect(question).toMatchObject({ text: "Proceed with the deploy?", answer: "text" });
  question.reply("yes");
  await expect(run.done).resolves.toEqual({ end: "finished" });
  expect(c).toHaveBeenLastCalledWith("yes\r");
  expect(sends.runFor("c")).toBeUndefined();
});

it("stops a multi-step Snippet when Browse mode turns on or the shell reconnects", async () => {
  const { broadcast, browse, sends, a, b, unregisterB } = setup();
  const unanswered = { type: "ask", question: "Ready?", answer: "none" } as const;
  const browsing = sends.startSteps({ broadcast, paneId: "a", name: "A", steps: [unanswered, { type: "key", key: "enter" }] })!;
  const dropped = sends.startSteps({ broadcast, paneId: "b", name: "B", steps: [unanswered, { type: "key", key: "enter" }] })!;
  await vi.advanceTimersByTimeAsync(0);
  browse.set("a", () => {});
  unregisterB();
  broadcast.register("tab", "b", vi.fn());
  await vi.advanceTimersByTimeAsync(500);
  await expect(browsing.done).resolves.toEqual({ end: "closed", step: 0 });
  await expect(dropped.done).resolves.toEqual({ end: "closed", step: 0 });
  expect(a).not.toHaveBeenCalled();
  expect(b).not.toHaveBeenCalled();
  expect(sends.store.getState().runs).toEqual([]);
  expect(sends.startSteps({ broadcast, paneId: "a", name: "A", steps: [{ type: "key", key: "enter" }] })).toBeNull();
});
