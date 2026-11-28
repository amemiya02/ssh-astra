import { afterEach, beforeEach, expect, it, vi } from "vitest";
import tauriConfig from "../../../src-tauri/tauri.conf.json";
import { mergeOutput, OUTPUT_MERGE_LIMIT, OUTPUT_MERGE_MS } from "./output-merge";

const text = (data: Uint8Array) => new TextDecoder().decode(data);
const bytes = (value: string) => new TextEncoder().encode(value);

let visibility: DocumentVisibilityState = "visible";
beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function hide() {
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
}

it("writes the first output after a quiet spell at once", () => {
  const writes: string[] = [];
  const merger = mergeOutput((data) => writes.push(text(data)));
  merger.push(bytes("a"));
  expect(writes).toEqual(["a"]);
  merger.dispose();
});

it("merges output arriving close together into one write, in order", () => {
  const writes: string[] = [];
  const merger = mergeOutput((data) => writes.push(text(data)));
  merger.push(bytes("a"));
  merger.push(bytes("b"));
  merger.push(bytes("c"));
  expect(writes).toEqual(["a"]);
  vi.advanceTimersByTime(OUTPUT_MERGE_MS);
  expect(writes).toEqual(["a", "bc"]);
  merger.push(bytes("d"));
  expect(writes).toEqual(["a", "bc"]);
  vi.advanceTimersByTime(OUTPUT_MERGE_MS);
  expect(writes).toEqual(["a", "bc", "d"]);
  merger.dispose();
});

it("writes at once again once output has stopped for a while", () => {
  const writes: string[] = [];
  const merger = mergeOutput((data) => writes.push(text(data)));
  merger.push(bytes("a"));
  vi.advanceTimersByTime(OUTPUT_MERGE_MS);
  vi.advanceTimersByTime(OUTPUT_MERGE_MS);
  merger.push(bytes("b"));
  expect(writes).toEqual(["a", "b"]);
  merger.dispose();
});

it("tells the writer how many messages each write holds", () => {
  const writes: number[] = [];
  const merger = mergeOutput((_, messages) => writes.push(messages));
  merger.push(bytes("a"));
  merger.push(bytes("b"));
  merger.push(bytes("c"));
  vi.advanceTimersByTime(OUTPUT_MERGE_MS);
  expect(writes).toEqual([1, 2]);
  merger.dispose();
});

it("writes a merge that reaches its limit without waiting", () => {
  const writes: number[] = [];
  const merger = mergeOutput((data) => writes.push(data.byteLength));
  merger.push(bytes("a"));
  merger.push(new Uint8Array(OUTPUT_MERGE_LIMIT - 1));
  expect(writes).toEqual([1]);
  merger.push(new Uint8Array(1));
  expect(writes).toEqual([1, OUTPUT_MERGE_LIMIT]);
  merger.dispose();
});

it("flush writes what is waiting now, so later screen work sees it first", () => {
  const writes: string[] = [];
  const merger = mergeOutput((data) => writes.push(text(data)));
  merger.push(bytes("a"));
  merger.push(bytes("b"));
  merger.flush();
  expect(writes).toEqual(["a", "b"]);
  merger.flush();
  vi.advanceTimersByTime(OUTPUT_MERGE_MS);
  expect(writes).toEqual(["a", "b"]);
  merger.dispose();
});

it("never waits on a timer while the window is hidden, where timers may be throttled or stopped", () => {
  const writes: string[] = [];
  const merger = mergeOutput((data) => writes.push(text(data)));
  merger.push(bytes("a"));
  merger.push(bytes("b"));
  hide();
  expect(writes).toEqual(["a", "b"]);
  merger.push(bytes("c"));
  merger.push(bytes("d"));
  expect(writes).toEqual(["a", "b", "c", "d"]);
  expect(vi.getTimerCount()).toBe(0);
  merger.dispose();
});

it("drops what is waiting when disposed and stops listening", () => {
  const writes: string[] = [];
  const merger = mergeOutput((data) => writes.push(text(data)));
  merger.push(bytes("a"));
  merger.push(bytes("b"));
  merger.dispose();
  vi.advanceTimersByTime(OUTPUT_MERGE_MS);
  hide();
  merger.push(bytes("c"));
  expect(writes).toEqual(["a"]);
});

it("keeps every window running scripts while it is hidden, so its Terminals keep acknowledging output", () => {
  // Every window is built from the first window's config (`windows.rs`). A
  // suspended WebView would leave its Terminals paused, holding back their Connections.
  expect(tauriConfig.app.windows[0]).toMatchObject({ backgroundThrottling: "disabled" });
});
