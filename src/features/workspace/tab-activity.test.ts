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
