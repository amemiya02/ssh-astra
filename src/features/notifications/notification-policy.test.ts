import { describe, expect, it } from "vitest";
import { commandFinishedNotice, shouldNotifyOutput, shouldNotifyTrigger, shouldSendNotification } from "./notification-policy";

it("drops a notification while the app window is in front", () => {
  expect(shouldSendNotification({ foreground: true, enabled: true })).toBe(false);
  expect(shouldSendNotification({ foreground: false, enabled: true })).toBe(true);
});

it("drops a background notification when its category is disabled", () => {
  expect(shouldSendNotification({ foreground: false, enabled: false })).toBe(false);
});

it("limits each Terminal independently to one program notification per second", () => {
  const eligible = { foreground: false, enabled: true };
  expect(shouldSendNotification({ ...eligible, terminal: { now: 1100 } })).toBe(true);
  expect(shouldSendNotification({ ...eligible, terminal: { now: 1100, lastSent: 101 } })).toBe(false);
  expect(shouldSendNotification({ ...eligible, terminal: { now: 1100, lastSent: 100 } })).toBe(true);
});

it("only sends a command completion after it exceeds the configured duration in the background", () => {
  const background = { foreground: false, enabled: true };
  const command = { durationMs: 10_001, thresholdMs: 10_000 };
  expect(shouldSendNotification({ ...background, command: { ...command, durationMs: 9_999 } })).toBe(false);
  expect(shouldSendNotification({ ...background, command: { ...command, durationMs: 10_000 } })).toBe(false);
  expect(shouldSendNotification({ ...background, command })).toBe(true);
  expect(shouldSendNotification({ ...background, command: { ...command, thresholdMs: 20_000 } })).toBe(false);
  expect(shouldSendNotification({ foreground: true, enabled: true, command })).toBe(false);
  expect(shouldSendNotification({ foreground: false, enabled: false, command })).toBe(false);
});

describe("a finished command in a tab", () => {
  const longCommand = { enabled: true, thresholdMs: 10_000 };
  const background = { windowFocused: false, tabVisible: true };
  const hiddenTab = { windowFocused: true, tabVisible: false };
  const watched = { windowFocused: true, tabVisible: true };

  it("follows the global long command setting when the tab asks for nothing", () => {
    expect(commandFinishedNotice({ tab: {}, attention: background, longCommand, durationMs: 10_001 })).toBe("longCommand");
    expect(commandFinishedNotice({ tab: {}, attention: background, longCommand, durationMs: 9_000 })).toBeNull();
    expect(commandFinishedNotice({ tab: {}, attention: background, longCommand: { ...longCommand, enabled: false }, durationMs: 60_000 })).toBeNull();
    // The global notification is for an app in the background only.
    expect(commandFinishedNotice({ tab: {}, attention: hiddenTab, longCommand, durationMs: 60_000 })).toBeNull();
  });

  it("lets the tab's setting win: every command, with the global setting off, and while another tab is in front", () => {
    const tab = { finish: true };
    expect(commandFinishedNotice({ tab, attention: background, longCommand, durationMs: 50 })).toBe("tab");
    expect(commandFinishedNotice({ tab, attention: background, longCommand: { ...longCommand, enabled: false }, durationMs: 50 })).toBe("tab");
    expect(commandFinishedNotice({ tab, attention: hiddenTab, longCommand, durationMs: 50 })).toBe("tab");
    expect(commandFinishedNotice({ tab, attention: { windowFocused: false, tabVisible: false }, longCommand, durationMs: 60_000 })).toBe("tab");
  });

  it("never notifies while the window has focus and the tab is shown", () => {
    expect(commandFinishedNotice({ tab: { finish: true }, attention: watched, longCommand, durationMs: 60_000 })).toBeNull();
    expect(commandFinishedNotice({ tab: {}, attention: watched, longCommand, durationMs: 60_000 })).toBeNull();
  });

  it("ignores the output setting for finished commands", () => {
    expect(commandFinishedNotice({ tab: { output: true }, attention: background, longCommand, durationMs: 50 })).toBeNull();
  });
});

describe("new output in a tab", () => {
  const unseen = { windowFocused: false, tabVisible: true };

  it("notifies only when the tab asks for it", () => {
    expect(shouldNotifyOutput({ tab: { output: true }, attention: unseen, notifiedSinceSeen: false })).toBe(true);
    expect(shouldNotifyOutput({ tab: {}, attention: unseen, notifiedSinceSeen: false })).toBe(false);
    expect(shouldNotifyOutput({ tab: { finish: true }, attention: unseen, notifiedSinceSeen: false })).toBe(false);
  });

  it("notifies when another tab of a focused window is shown, never when this one is", () => {
    const tab = { output: true };
    expect(shouldNotifyOutput({ tab, attention: { windowFocused: true, tabVisible: false }, notifiedSinceSeen: false })).toBe(true);
    expect(shouldNotifyOutput({ tab, attention: { windowFocused: true, tabVisible: true }, notifiedSinceSeen: false })).toBe(false);
  });

  it("notifies once until the tab has been seen again", () => {
    expect(shouldNotifyOutput({ tab: { output: true }, attention: unseen, notifiedSinceSeen: true })).toBe(false);
  });
});

it("notifies for a Trigger unless its tab is shown in a focused window", () => {
  expect(shouldNotifyTrigger({ windowFocused: true, tabVisible: true })).toBe(false);
  expect(shouldNotifyTrigger({ windowFocused: true, tabVisible: false })).toBe(true);
  expect(shouldNotifyTrigger({ windowFocused: false, tabVisible: true })).toBe(true);
});
