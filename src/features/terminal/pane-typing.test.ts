import { expect, it } from "vitest";
import { createPaneTypings, planPaneTyping, type PaneTypingState } from "./pane-typing";

const idle: PaneTypingState = { live: true, browse: false, tmuxView: false, alternateScreen: false, atEmptyPrompt: true };

it("runs a command only at an empty prompt", () => {
  expect(planPaneTyping("command", idle)).toBe("run");
  expect(planPaneTyping("command", { ...idle, atEmptyPrompt: false })).toBe("paste");
});

it("inserts text as a paste without Enter, even at an empty prompt or in a full-screen program", () => {
  expect(planPaneTyping("insert", idle)).toBe("paste");
  expect(planPaneTyping("insert", { ...idle, atEmptyPrompt: false, alternateScreen: true })).toBe("paste");
});

it("types no command into a full-screen program", () => {
  expect(planPaneTyping("command", { ...idle, atEmptyPrompt: false, alternateScreen: true })).toBe("refuse");
});

it.each(["insert", "command"] as const)("refuses to %s in browse mode, in tmux view or without a live shell", (kind) => {
  expect(planPaneTyping(kind, { ...idle, browse: true })).toBe("browse");
  expect(planPaneTyping(kind, { ...idle, tmuxView: true })).toBe("refuse");
  expect(planPaneTyping(kind, { ...idle, live: false })).toBe("refuse");
});

it("finds a pane's typing only while it is registered", () => {
  const typings = createPaneTypings();
  const typing = { insert: () => "typed" as const, command: () => "ran" as const };
  const unregister = typings.register("pane", typing);
  expect(typings.get("pane")).toBe(typing);
  const newer = { ...typing };
  const unregisterNewer = typings.register("pane", newer);
  unregister();
  expect(typings.get("pane")).toBe(newer);
  unregisterNewer();
  expect(typings.get("pane")).toBeUndefined();
});
