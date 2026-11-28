import { describe, expect, it } from "vitest";
import type { Host } from "@/lib/ipc/hosts";
import { canMoveToWindow } from "./tab-window-move";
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
