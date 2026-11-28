import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTabActivity, statusClearDelay, tabSeen } from "./tab-activity";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
});
afterEach(() => vi.useRealTimers());

const seen = (activity: ReturnType<typeof createTabActivity>, tabId: string) => tabSeen(activity.store.getState(), tabId);

describe("tab activity", () => {
  it("clears a background tab's status a moment after it is focused", () => {
    const activity = createTabActivity();
    activity.updateWorkspace("a", ["a", "b"]);
    activity.output("b");
    expect(seen(activity, "b")).toEqual({ unread: true, acknowledgedAt: 0, watched: false });

    activity.updateWorkspace("b", ["a", "b"]);
    vi.advanceTimersByTime(statusClearDelay - 1);
    expect(seen(activity, "b")).toEqual({ unread: true, acknowledgedAt: 0, watched: false });

    vi.advanceTimersByTime(1);
    expect(seen(activity, "b")).toEqual({ unread: false, acknowledgedAt: 1_000 + statusClearDelay, watched: true });
  });

  it("keeps the status when the tab is left again before the delay", () => {
    const activity = createTabActivity();
    activity.updateWorkspace("a", ["a", "b"]);
    activity.output("b");
    activity.updateWorkspace("b", ["a", "b"]);
    vi.advanceTimersByTime(statusClearDelay / 2);
    activity.updateWorkspace("a", ["a", "b"]);
    vi.advanceTimersByTime(statusClearDelay);

    expect(seen(activity, "b")).toEqual({ unread: true, acknowledgedAt: 0, watched: false });
    expect(seen(activity, "a").watched).toBe(true);
  });

  it("counts what ended while the tab was watched as seen when it is left", () => {
    const activity = createTabActivity();
    activity.updateWorkspace("a", ["a", "b"]);
    vi.advanceTimersByTime(statusClearDelay + 5_000);
    activity.updateWorkspace("b", ["a", "b"]);

    expect(seen(activity, "a")).toEqual({ unread: false, acknowledgedAt: 1_000 + statusClearDelay + 5_000, watched: false });
  });

  it("forgets closed tabs", () => {
    const activity = createTabActivity();
    activity.updateWorkspace("a", ["a", "b"]);
    vi.advanceTimersByTime(statusClearDelay);
    activity.updateWorkspace("b", ["b"]);
    vi.advanceTimersByTime(statusClearDelay);
    activity.updateWorkspace(null, []);

    expect(activity.store.getState().acknowledged.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("tab notifications", () => {
  const output = new Map([["b", { output: true }]]);

  it("gives a tab's notification settings and whether the user is looking at it", () => {
    let focused = true;
    const activity = createTabActivity({ windowFocused: () => focused });
    activity.updateWorkspace("a", ["a", "b"], new Map([["a", { finish: true }]]));

    expect(activity.notification("a")).toEqual({ notify: { finish: true }, attention: { windowFocused: true, tabVisible: true } });
    expect(activity.notification("b")).toEqual({ notify: {}, attention: { windowFocused: true, tabVisible: false } });
    focused = false;
    expect(activity.notification("a").attention).toEqual({ windowFocused: false, tabVisible: true });
  });

  it("tells about new output once until the tab is shown in the focused window again", () => {
    const activity = createTabActivity({ windowFocused: () => true });
    activity.updateWorkspace("a", ["a", "b"], output);

    expect(activity.claimOutputNotice("b")).toBe(true);
    expect(activity.claimOutputNotice("b")).toBe(false);
    expect(activity.claimOutputNotice("a")).toBe(false);

    activity.updateWorkspace("b", ["a", "b"], output);
    expect(activity.claimOutputNotice("b")).toBe(false);
    activity.updateWorkspace("a", ["a", "b"], output);
    expect(activity.claimOutputNotice("b")).toBe(true);
  });

  it("counts the shown tab as seen again when its window regains focus", () => {
    let focused = false;
    const activity = createTabActivity({ windowFocused: () => focused });
    const stop = activity.listen();
    activity.updateWorkspace("b", ["a", "b"], output);

    expect(activity.claimOutputNotice("b")).toBe(true);
    expect(activity.claimOutputNotice("b")).toBe(false);
    activity.updateWorkspace("b", ["a", "b"], output);
    expect(activity.claimOutputNotice("b")).toBe(false);

    focused = true;
    window.dispatchEvent(new FocusEvent("focus"));
    focused = false;
    expect(activity.claimOutputNotice("b")).toBe(true);
    stop();
  });

  it("forgets the settings of closed tabs and of tabs that turned them off", () => {
    const activity = createTabActivity({ windowFocused: () => false });
    activity.updateWorkspace("a", ["a", "b"], output);
    expect(activity.claimOutputNotice("b")).toBe(true);

    activity.updateWorkspace("a", ["a", "b"]);
    expect(activity.claimOutputNotice("b")).toBe(false);
    activity.updateWorkspace("a", ["a", "b"], output);
    expect(activity.claimOutputNotice("b")).toBe(true);
  });
});
