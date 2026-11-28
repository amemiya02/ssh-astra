import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startTimedSend, timedSendLines, type TimedSendTarget } from "./timed-send";

function fakeTerminal(id: string) {
  const lines: string[] = [];
  let alive = true;
  const target: TimedSendTarget = {
    id,
    live: () => alive,
    write: async (line) => { lines.push(line); },
  };
  return { target, lines, close: () => { alive = false; } };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("splits text into lines, without an empty last one from a trailing break", () => {
  expect(timedSendLines("ls\r\npwd\n\nwhoami\n")).toEqual(["ls", "pwd", "", "whoami"]);
  expect(timedSendLines("")).toEqual([]);
  expect(timedSendLines("\n")).toEqual([""]);
});

it("sends the first line at once and each next one after the interval, to every target", async () => {
  const a = fakeTerminal("a");
  const b = fakeTerminal("b");
  const progress = vi.fn();
  const send = startTimedSend({ lines: ["one", "two", "three"], intervalMs: 1000, targets: [a.target, b.target], onProgress: progress });

  await vi.advanceTimersByTimeAsync(0);
  expect(a.lines).toEqual(["one"]);
  expect(b.lines).toEqual(["one"]);
  expect(progress).toHaveBeenLastCalledWith({ sent: 1, total: 3, targets: 2 });

  await vi.advanceTimersByTimeAsync(999);
  expect(a.lines).toEqual(["one"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(a.lines).toEqual(["one", "two"]);

  await vi.advanceTimersByTimeAsync(1000);
  expect(b.lines).toEqual(["one", "two", "three"]);
  await expect(send.done).resolves.toEqual({ end: "finished", sent: 3, total: 3 });
});

it("stops sending once cancelled", async () => {
  const a = fakeTerminal("a");
  const send = startTimedSend({ lines: ["one", "two", "three"], intervalMs: 500, targets: [a.target] });
  await vi.advanceTimersByTimeAsync(0);
  send.cancel();
  await vi.advanceTimersByTimeAsync(5000);
  expect(a.lines).toEqual(["one"]);
  await expect(send.done).resolves.toEqual({ end: "cancelled", sent: 1, total: 3 });
});

it("leaves a target out once it closes, and stops when none is left", async () => {
  const a = fakeTerminal("a");
  const b = fakeTerminal("b");
  const progress = vi.fn();
  const send = startTimedSend({ lines: ["one", "two", "three", "four"], intervalMs: 100, targets: [a.target, b.target], onProgress: progress });
  await vi.advanceTimersByTimeAsync(0);
  a.close();
  await vi.advanceTimersByTimeAsync(100);
  expect(a.lines).toEqual(["one"]);
  expect(b.lines).toEqual(["one", "two"]);
  expect(progress).toHaveBeenLastCalledWith({ sent: 2, total: 4, targets: 1 });

  b.close();
  await vi.advanceTimersByTimeAsync(1000);
  expect(b.lines).toEqual(["one", "two"]);
  await expect(send.done).resolves.toEqual({ end: "targetsClosed", sent: 2, total: 4 });
});

it("leaves out a target whose write fails", async () => {
  const a = fakeTerminal("a");
  const failing: TimedSendTarget = { id: "f", live: () => true, write: vi.fn().mockRejectedValue(new Error("gone")) };
  const send = startTimedSend({ lines: ["one", "two"], intervalMs: 100, targets: [failing, a.target] });
  await vi.advanceTimersByTimeAsync(200);
  expect(failing.write).toHaveBeenCalledOnce();
  expect(a.lines).toEqual(["one", "two"]);
  await expect(send.done).resolves.toEqual({ end: "finished", sent: 2, total: 2 });
});

it("waits for a slow write before counting the interval to the next line", async () => {
  let release: () => void = () => {};
  const lines: string[] = [];
  const slow: TimedSendTarget = {
    id: "slow",
    live: () => true,
    write: (line) => {
      lines.push(line);
      return line === "one" ? new Promise((resolve) => { release = resolve; }) : Promise.resolve();
    },
  };
  startTimedSend({ lines: ["one", "two"], intervalMs: 100, targets: [slow] });
  await vi.advanceTimersByTimeAsync(500);
  expect(lines).toEqual(["one"]);
  release();
  await vi.advanceTimersByTimeAsync(99);
  expect(lines).toEqual(["one"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(lines).toEqual(["one", "two"]);
});
