import { describe, expect, it } from "vitest";
import { strongestTabStatus, tabCommandStatus, type PaneStatus } from "./tab-status";

const unseen = { unread: false, acknowledgedAt: 0, watched: false };
const running: PaneStatus = { command: {} };
const failed: PaneStatus = { command: { endedAt: 200, exitCode: 2 } };
const succeeded: PaneStatus = { command: { endedAt: 200, exitCode: 0 } };
const progress: PaneStatus = { progress: { state: "normal", value: 40 } };
const needsInput: PaneStatus = { needsInput: true };

describe("tabCommandStatus", () => {
  it("shows nothing for a quiet tab", () => {
    expect(tabCommandStatus([{}], unseen)).toBeNull();
    expect(tabCommandStatus([], unseen)).toBeNull();
  });

  it("orders needs input, failed, running, progress, succeeded, then new output", () => {
    const all = [succeeded, progress, running, failed, needsInput];
    expect(tabCommandStatus(all, { ...unseen, unread: true })).toEqual({ kind: "needsInput" });
    expect(tabCommandStatus(all.slice(0, 4), unseen)).toEqual({ kind: "failed", exitCode: 2 });
    expect(tabCommandStatus(all.slice(0, 3), unseen)).toEqual({ kind: "running", progress: { state: "normal", value: 40 } });
    expect(tabCommandStatus(all.slice(0, 2), unseen)).toEqual({ kind: "progress", progress: { state: "normal", value: 40 } });
    expect(tabCommandStatus(all.slice(0, 1), { ...unseen, unread: true })).toEqual({ kind: "succeeded" });
    expect(tabCommandStatus([{}], { ...unseen, unread: true })).toEqual({ kind: "newOutput" });
  });

  it("names a running command plainly when no program reports progress", () => {
    expect(tabCommandStatus([running], unseen)).toEqual({ kind: "running" });
  });

  it("forgets a finished command once the tab saw it, but not a newer one", () => {
    expect(tabCommandStatus([failed], { ...unseen, acknowledgedAt: 200 })).toBeNull();
    expect(tabCommandStatus([succeeded], { ...unseen, acknowledgedAt: 300 })).toBeNull();
    expect(tabCommandStatus([failed], { ...unseen, acknowledgedAt: 199 })).toEqual({ kind: "failed", exitCode: 2 });
  });

  it("ignores a command whose shell went away without an exit code", () => {
    expect(tabCommandStatus([{ command: { endedAt: 200 } }], unseen)).toBeNull();
  });

  it("keeps only what is still happening on a tab the user is watching", () => {
    const watched = { ...unseen, watched: true };
    expect(tabCommandStatus([failed, running, succeeded], watched)).toBeNull();
    expect(tabCommandStatus([running, progress], watched)).toEqual({ kind: "progress", progress: { state: "normal", value: 40 } });
    expect(tabCommandStatus([failed, needsInput], watched)).toEqual({ kind: "needsInput" });
  });
});

describe("strongestTabStatus", () => {
  it("picks the most urgent status of several tabs", () => {
    expect(strongestTabStatus([null, { kind: "newOutput" }, { kind: "running" }, { kind: "succeeded" }])).toEqual({ kind: "running" });
    expect(strongestTabStatus([null, null])).toBeNull();
  });
});
