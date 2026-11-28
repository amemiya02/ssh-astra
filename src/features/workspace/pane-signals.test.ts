import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPaneSignals, progressTimeout } from "./pane-signals";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("pane signals", () => {
  it("clears reported progress five seconds after its last update", () => {
    const signals = createPaneSignals();
    const changed = vi.fn();
    signals.subscribe(changed);

    signals.progress("a", { state: "normal", value: 10 });
    vi.advanceTimersByTime(progressTimeout - 1);
    signals.progress("a", { state: "normal", value: 20 });
    vi.advanceTimersByTime(progressTimeout - 1);
    expect(signals.get("a")?.progress).toEqual({ state: "normal", value: 20 });

    vi.advanceTimersByTime(1);
    expect(signals.get("a")?.progress).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(3);
    expect(progressTimeout).toBe(5000);
  });

  it("removes progress when the program says so or the pane goes", () => {
    const signals = createPaneSignals();
    signals.progress("a", { state: "indeterminate" });
    signals.progress("a", null);
    expect(signals.get("a")?.progress).toBeUndefined();

    signals.progress("b", { state: "paused", value: 5 });
    signals.needsInput("b", true);
    signals.remove("b");
    expect(signals.get("b")).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a pending sign-in question until it is answered", () => {
    const signals = createPaneSignals();
    signals.needsInput("a", true);
    vi.advanceTimersByTime(progressTimeout * 2);
    expect(signals.get("a")?.needsInput).toBe(true);
    signals.needsInput("a", false);
    expect(signals.get("a")?.needsInput).toBeFalsy();
  });

  it("keeps the shell's reported directory until it changes or the Terminal goes", () => {
    const signals = createPaneSignals();
    const changed = vi.fn();
    signals.subscribe(changed);
    signals.cwd("a", "/srv");
    signals.cwd("a", "/srv");
    signals.progress("a", { state: "indeterminate" });
    signals.progress("a", null);
    expect(signals.get("a")?.cwd).toBe("/srv");
    expect(changed).toHaveBeenCalledTimes(3);

    signals.cwd("a", undefined);
    expect(signals.get("a")).toBeUndefined();
  });
});
