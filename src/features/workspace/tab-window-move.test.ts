import { describe, expect, it } from "vitest";
import type { Host } from "@/lib/ipc/hosts";
import { canMoveToWindow, dragOutRefusal } from "./tab-window-move";
import { newPane, type Pane, type Tab } from "./tabs";

const host: Host = {
  id: "web", name: "web", address: "10.0.0.5", port: 22, user: "deploy",
  auth: { type: "password" }, jumpHost: null, groupId: null, forwards: [],
};
const tab = (pane: Pane): Tab => ({ id: "t", activePaneId: pane.id, layout: { type: "pane", pane } });
const restored = (restoreConnection: Pane["restoreConnection"]): Pane =>
  ({ ...newPane({ kind: "remote-terminal", host }, "p"), status: "disconnected", restoreConnection });

describe("moving a tab to a new Window", () => {
  it("takes restored remote panes that have not started connecting, and no pane waiting in the queue", () => {
    const live = new Map<string, unknown>();
    expect(canMoveToWindow(tab(restored("manual")), live)).toBe(true);
    expect(canMoveToWindow(tab(restored("whenShown")), live)).toBe(true);
    expect(canMoveToWindow(tab(restored({ order: 0 })), live)).toBe(false);
  });
});

describe("dragging a tab out of its Window", () => {
  const terminalTab = (pane: Pane): Tab => tab(pane);
  const connected = { ...newPane({ kind: "remote-terminal", host }, "p"), status: "connected" } as Pane;
  const live = new Map<string, unknown>([["p", {}]]);
  const into = (destination: "newWindow" | "window", extra: Partial<Parameters<typeof dragOutRefusal>[1]> = {}) =>
    ({ live, tmuxView: new Set<string>(), destination, onlyTab: false, ...extra });

  it("moves a Terminal tab to a new Window or into another one", () => {
    expect(dragOutRefusal(terminalTab(connected), into("newWindow"))).toBeNull();
    expect(dragOutRefusal(terminalTab(connected), into("window"))).toBeNull();
  });

  it("moves a locked tab, which stays locked in its new Window", () => {
    expect(dragOutRefusal({ ...terminalTab(connected), locked: true }, into("newWindow"))).toBeNull();
  });

  it("moves a never-connected tab waiting to connect when shown", () => {
    expect(dragOutRefusal(terminalTab(restored("whenShown")), into("window", { live: new Map() }))).toBeNull();
  });

  it("keeps Home and tabs without a Terminal in their Window", () => {
    expect(dragOutRefusal(terminalTab(newPane({ kind: "home" }, "h")), into("window"))).toBe("home");
    for (const kind of [{ kind: "sftp", host }, { kind: "transfers" }, { kind: "settings" }, { kind: "port-forwards", host }] as const) {
      expect(dragOutRefusal(terminalTab(newPane(kind, "x")), into("newWindow"))).toBe("notTerminal");
    }
  });

  it("refuses a tab showing a tmux view", () => {
    expect(dragOutRefusal(terminalTab(connected), into("newWindow", { tmuxView: new Set(["p"]) }))).toBe("tmuxView");
  });

  it("refuses a Terminal still opening", () => {
    expect(dragOutRefusal(terminalTab(connected), into("newWindow", { live: new Map() }))).toBe("notReady");
  });

  it("leaves a Window's only tab where it is unless it goes into another Window", () => {
    expect(dragOutRefusal(terminalTab(connected), into("newWindow", { onlyTab: true }))).toBe("onlyTab");
    expect(dragOutRefusal(terminalTab(connected), into("window", { onlyTab: true }))).toBeNull();
  });
});
