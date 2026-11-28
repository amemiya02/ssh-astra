import { describe, expect, it } from "vitest";
import type { Host } from "@/lib/ipc/hosts";
import { newPane, tabsReducer, tmuxPaneId, tmuxTabId, type Pane, type TabsAction, type TabsState } from "@/features/workspace/tabs";
import { parseTmuxLayout } from "./tmux-layout";
import { tmuxRequestFor } from "./tmux-workspace";

const host: Host = {
  id: "web", name: "web", address: "10.0.0.5", port: 22, user: "deploy", auth: { type: "password" }, jumpHost: null, groupId: null, forwards: [],
};
const gateway: Pane = { id: "g", kind: "remote-terminal", host, status: "connected", terminalId: 7 };
const pane = (n: number) => tmuxPaneId("g", n);

/** The Terminal tmux runs in, a Local terminal tab, and tmux window @1 laid out as `layout`, shown. */
function tmuxWindow(layout: string, activePane = 1): TabsState {
  const state: TabsState = {
    tabs: [
      { id: "a", layout: { type: "pane", pane: gateway }, activePaneId: "g" },
      { id: "b", layout: { type: "pane", pane: { id: "b.1", kind: "local-terminal" } }, activePaneId: "b.1" },
    ],
    activeId: "a",
  };
  return [
    { type: "tmuxView", paneId: "g", active: true },
    { type: "tmuxWindows", paneId: "g", current: 1, windows: [
      { id: 1, name: "bash", layout: parseTmuxLayout(layout)!, activePane },
      { id: 2, name: "logs", layout: parseTmuxLayout("b25d,80x24,0,0,9")!, activePane: 9 },
    ] },
  ].reduce((next, action) => tabsReducer(next, action as TabsAction), state);
}

const sideBySide = "c0de,80x24,0,0{40x24,0,0,1,39x24,41,0,2}";
const nested = "c0de,80x24,0,0{40x24,0,0,1,39x24,41,0[39x12,41,0,2,39x11,41,13,3]}";
const request = (state: TabsState, action: TabsAction) => tmuxRequestFor(state, action)?.actions;

describe("tmux view: what the app does to a tmux window's tab becomes a tmux command", () => {
  it("splits, closes and renames through tmux", () => {
    const state = tmuxWindow(sideBySide);
    expect(state.activeId).toBe(tmuxTabId("g", 1));

    expect(tmuxRequestFor(state, { type: "split", orientation: "vertical", pane: newPane({ kind: "local-terminal" }), paneId: pane(2) }))
      .toEqual({ view: "g", actions: [{ type: "splitPane", pane: 2, orientation: "vertical" }] });
    // The focused pane when none is named.
    expect(request(state, { type: "split", orientation: "horizontal", pane: newPane({ kind: "local-terminal" }) }))
      .toEqual([{ type: "splitPane", pane: 1, orientation: "horizontal" }]);
    expect(request(state, { type: "closePane", paneId: pane(2) })).toEqual([{ type: "killPane", pane: 2 }]);
    expect(request(state, { type: "close", id: tmuxTabId("g", 2) })).toEqual([{ type: "killWindow", window: 2 }]);
    expect(request(state, { type: "renameTab", id: tmuxTabId("g", 1), title: "  build " }))
      .toEqual([{ type: "renameWindow", window: 1, name: "build" }]);
  });

  it("resizes in tmux's cells: a divider dragged sets a width or height, a keyboard step moves an edge", () => {
    const state = tmuxWindow(nested);
    const tab = tmuxTabId("g", 1);

    // A quarter of the 79 columns the two sides share.
    expect(request(state, { type: "resizeSplit", tabId: tab, path: [], after: 0, fraction: 0.25 }))
      .toEqual([{ type: "resizePaneTo", pane: 1, rows: undefined, cols: 20 }]);
    expect(request(state, { type: "resizeSplit", tabId: tab, path: [1], after: 0, fraction: 0.75 }))
      .toEqual([{ type: "resizePaneTo", pane: 2, rows: 17, cols: undefined }]);
    // A step is 5% of the window, at least one cell.
    expect(request(state, { type: "resizePane", direction: "right" }))
      .toEqual([{ type: "resizePane", pane: 1, direction: "right", cells: 4 }]);
    // No divider runs that way.
    expect(request(state, { type: "resizePane", direction: "up" })).toBeUndefined();
  });

  it("measures a divider from the side whose nearest split it is", () => {
    // Pane 2's nearest side-by-side split is the inner one: the outer divider is moved through pane 3.
    const state = tmuxWindow("c0de,80x24,0,0{40x24,0,0[40x12,0,0{20x12,0,0,1,19x12,21,0,2},40x11,0,13,3],39x24,41,0,4}");
    expect(request(state, { type: "resizeSplit", tabId: tmuxTabId("g", 1), path: [], after: 0, fraction: 0.5 }))
      .toEqual([{ type: "resizePaneTo", pane: 3, rows: undefined, cols: 40 }]);
  });

  it("rearranges panes through tmux: dropped in the middle they swap, on a side the pane goes there", () => {
    const state = tmuxWindow(sideBySide);

    expect(request(state, { type: "movePane", paneId: pane(1), targetPaneId: pane(2), zone: "center" }))
      .toEqual([{ type: "swapPane", source: 1, target: 2 }]);
    expect(request(state, { type: "movePane", paneId: pane(1), targetPaneId: pane(2), zone: "down" }))
      .toEqual([{ type: "movePane", source: 1, target: 2, side: "down" }]);
    expect(request(state, { type: "swapPane", direction: "right" })).toEqual([{ type: "swapPane", source: 1, target: 2 }]);
    expect(request(state, { type: "swapPane", direction: "left" })).toBeUndefined();
  });

  it("tells tmux which pane and window the user focused", () => {
    const state = tmuxWindow(sideBySide);

    expect(request(state, { type: "focusPane", paneId: pane(2) })).toEqual([{ type: "selectPane", pane: 2 }]);
    expect(request(state, { type: "cyclePane", step: 1 })).toEqual([{ type: "selectPane", pane: 2 }]);
    expect(request(state, { type: "focusPaneInDirection", direction: "right" })).toEqual([{ type: "selectPane", pane: 2 }]);
    expect(request(state, { type: "focusPane", paneId: pane(1) })).toBeUndefined();
    expect(request(state, { type: "activate", id: tmuxTabId("g", 2) })).toEqual([{ type: "selectWindow", window: 2 }]);
    // A click in another window's pane shows that window with that pane.
    expect(request(state, { type: "focusPane", paneId: pane(9) })).toEqual([{ type: "selectWindow", window: 2 }]);
    // Leaving tmux view's tabs tells tmux nothing.
    expect(request(state, { type: "activate", id: "b" })).toBeUndefined();
  });

  it("leaves every other tab to the app", () => {
    const state = tabsReducer(tmuxWindow(sideBySide), { type: "activate", id: "b" });

    for (const action of [
      { type: "split", orientation: "vertical", pane: newPane({ kind: "local-terminal" }) },
      { type: "closePane", paneId: "b.1" },
      { type: "close", id: "b" },
      { type: "renameTab", id: "a", title: "x" },
      { type: "resizePane", direction: "right" },
      { type: "focusPane", paneId: "g" },
      { type: "activate", id: "a" },
    ] satisfies TabsAction[]) {
      expect(tmuxRequestFor(state, action), action.type).toBeUndefined();
    }
  });
});
