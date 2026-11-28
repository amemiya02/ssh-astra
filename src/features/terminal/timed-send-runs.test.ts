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
