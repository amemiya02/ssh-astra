import { describe, expect, it } from "vitest";
import { parseTmuxLayout } from "@/features/tmux/tmux-layout";
import type { Host } from "@/lib/ipc/hosts";
import {
  canDuplicateTab,
  canSplit,
  countTerminalsClosing,
  paneDropAction,
  tabPanes,
  tabsReducer,
  tabTitle,
  tmuxPaneId,
  tmuxTabId,
  type Pane,
  type PaneLayout,
  type TabsAction,
  type TabsState,
  type TmuxWindow,
} from "./tabs";
import { serializeWorkspaceLayout } from "./workspace-layout";

const host: Host = {
  id: "web", name: "web", address: "10.0.0.5", port: 22, user: "deploy", auth: { type: "password" }, jumpHost: null, groupId: null, forwards: [],
};
const gateway: Pane = { id: "g", kind: "remote-terminal", host, status: "connected", terminalId: 7 };
const t = (key: string) => key;

function window(id: number, layout: string, name = `w${id}`, activePane?: number): TmuxWindow {
  return { id, name, layout: parseTmuxLayout(layout)!, activePane };
}

function inTmuxView(): TabsState {
  const state: TabsState = {
    tabs: [
      { id: "a", layout: { type: "pane", pane: gateway }, activePaneId: "g" },
      { id: "b", layout: { type: "pane", pane: { id: "b.1", kind: "local-terminal" } }, activePaneId: "b.1" },
    ],
    activeId: "a",
  };
  return tabsReducer(state, { type: "tmuxView", paneId: "g", active: true });
}

const run = (state: TabsState, ...actions: TabsAction[]) => actions.reduce(tabsReducer, state);

/** A layout as tmux pane numbers and ratios, to compare with what tmux described. */
function shape(layout: PaneLayout): unknown {
  if (layout.type === "pane") {
    const pane = layout.pane;
    return pane.kind === "tmux-pane" ? `%${pane.tmuxPane} ${pane.cols}x${pane.rows}` : pane.id;
  }
  return { [layout.orientation]: layout.children.map((child) => [Math.round(child.ratio * 1000) / 1000, shape(child.layout)]) };
}

describe("tmux view: windows become tabs and panes become panes", () => {
  it("lays a window out as tmux does, nested and in tmux's proportions, as a tab right after its Terminal", () => {
    // %1 on the left (60 columns); on the right %2 (16 rows) above %3 (7 rows).
    const state = run(inTmuxView(), {
      type: "tmuxWindows", paneId: "g", current: 1,
      windows: [window(1, "c0de,100x24,0,0{60x24,0,0,1,39x24,61,0[39x16,61,0,2,39x7,61,17,3]}", "vim")],
    });

    expect(state.tabs.map((tab) => tab.id)).toEqual(["a", tmuxTabId("g", 1), "b"]);
    const tab = state.tabs[1]!;
    expect(shape(tab.layout)).toEqual({ horizontal: [
      [0.606, "%1 60x24"],
      [0.394, { vertical: [[0.696, "%2 39x16"], [0.304, "%3 39x7"]] }],
    ] });
    expect(tabPanes(tab).every((pane) => pane.kind === "tmux-pane" && pane.view === "g" && pane.host === host)).toBe(true);
    expect(tabTitle(tab, t, 1)).toBe("vim");
    // The user started tmux from this Terminal, so tmux's current window is shown.
    expect(state.activeId).toBe(tab.id);
  });

  it("follows new windows, splits and closed windows, keeping each pane's identity", () => {
    const first = run(inTmuxView(), { type: "tmuxWindows", paneId: "g", windows: [window(1, "b25d,80x24,0,0,1")] });
    const pane = tabPanes(first.tabs[1]!)[0]!;
    const split = run(first, {
      type: "tmuxWindows", paneId: "g",
      windows: [window(1, "c0de,80x24,0,0[80x12,0,0,1,80x11,0,13,4]"), window(2, "b25d,80x24,0,0,2", "logs")],
    });

    expect(split.tabs.map((tab) => tab.id)).toEqual(["a", tmuxTabId("g", 1), tmuxTabId("g", 2), "b"]);
    expect(shape(split.tabs[1]!.layout)).toEqual({ vertical: [[0.522, "%1 80x12"], [0.478, "%4 80x11"]] });
    expect(tabPanes(split.tabs[1]!)[0]!.id).toBe(pane.id);

    const closed = run(split, { type: "tmuxWindows", paneId: "g", windows: [window(2, "b25d,80x24,0,0,2", "logs")] });
    expect(closed.tabs.map((tab) => tab.id)).toEqual(["a", tmuxTabId("g", 2), "b"]);
  });

  it("gives each pane room for its padding and scrollbar besides tmux's cells", () => {
    const state = run(inTmuxView(), { type: "tmuxWindows", paneId: "g", chrome: { cols: 3, rows: 1 }, windows: [
      window(1, "c0de,80x24,0,0{40x24,0,0,1,39x24,41,0[39x12,41,0,2,39x11,41,13,3]}"),
    ] });

    // 40 + 3 against 39 + 3, and 12 + 1 against 11 + 1.
    expect(shape(state.tabs[1]!.layout)).toEqual({ horizontal: [
      [0.506, "%1 40x24"],
      [0.494, { vertical: [[0.52, "%2 39x12"], [0.48, "%3 39x11"]] }],
    ] });
  });

  it("holds more panes than a tab of the app may", () => {
    const cells = Array.from({ length: 10 }, (_, i) => `8x24,${i * 9},0,${i}`).join(",");
    const state = run(inTmuxView(), { type: "tmuxWindows", paneId: "g", windows: [window(1, `c0de,89x24,0,0{${cells}}`)] });

    expect(tabPanes(state.tabs[1]!)).toHaveLength(10);
  });

  it("moves focus to the pane tmux makes active, and to tmux's current window only while the user looks at tmux view", () => {
    const layout = "c0de,80x24,0,0{40x24,0,0,1,39x24,41,0,2}";
    let state = run(inTmuxView(), { type: "tmuxWindows", paneId: "g", windows: [window(1, layout, "w1", 1)], current: 1 });
    const tabId = tmuxTabId("g", 1);
    state = run(state, { type: "focusPane", paneId: tmuxPaneId("g", 2) });
    // A rename in tmux leaves the focus the user chose.
    state = run(state, { type: "tmuxWindows", paneId: "g", windows: [window(1, layout, "renamed", 1)] });
    expect(state.tabs[1]!.activePaneId).toBe(tmuxPaneId("g", 2));
    state = run(state, { type: "focusPane", paneId: tmuxPaneId("g", 1) });
    state = run(state, { type: "tmuxWindows", paneId: "g", windows: [window(1, layout, "renamed", 2)] });
    expect(state.tabs[1]!.activePaneId).toBe(tmuxPaneId("g", 2));

    state = run(state, { type: "activate", id: "b" });
    state = run(state, { type: "tmuxWindows", paneId: "g", windows: [window(1, layout), window(2, "b25d,80x24,0,0,3")], current: 2 });
    expect(state.activeId).toBe("b");
    state = run(state, { type: "activate", id: tabId });
    state = run(state, { type: "tmuxWindows", paneId: "g", windows: [window(1, layout), window(2, "b25d,80x24,0,0,3")], current: 2 });
    expect(state.activeId).toBe(tmuxTabId("g", 2));
  });

  it("closes the tmux windows' tabs, back to the Terminal, once tmux view ends or its Terminal closes", () => {
    const shown = run(inTmuxView(),
      { type: "tmuxWindows", paneId: "g", windows: [window(1, "b25d,80x24,0,0,1"), window(2, "b25d,80x24,0,0,2")], current: 2 });

    const left = run(shown, { type: "tmuxView", paneId: "g", active: false });
    expect(left.tabs.map((tab) => tab.id)).toEqual(["a", "b"]);
    expect(left.activeId).toBe("a");

    const closed = run(shown, { type: "close", id: "a" });
    expect(closed.tabs.map((tab) => tab.id)).toEqual(["b"]);
    // Windows reported for a Terminal no longer in tmux view open nothing.
    expect(run(left, { type: "tmuxWindows", paneId: "g", windows: [window(1, "b25d,80x24,0,0,1")] })).toBe(left);
  });

  it("leaves a tmux window's layout, name and life to tmux, which the app asks", () => {
    const state = run(inTmuxView(),
      { type: "tmuxWindows", paneId: "g", windows: [window(1, "c0de,80x24,0,0{40x24,0,0,1,39x24,41,0,2}")], current: 1 });
    const tab = state.tabs[1]!;
    const [one, two] = tabPanes(tab);

    // Offered, but done by tmux (`tmuxRequestFor`).
    expect(canSplit(tab)).toBe(true);
    expect(canDuplicateTab(tab)).toBe(false);
    expect(tabsReducer(state, { type: "split", orientation: "vertical", pane: { id: "x", kind: "local-terminal" } })).toEqual(state);
    expect(paneDropAction(state, { type: "pane", paneId: one!.id }, two!.id, "center")).toEqual(
      { type: "movePane", paneId: one!.id, targetPaneId: two!.id, zone: "center" });
    expect(paneDropAction(state, { type: "pane", paneId: one!.id }, one!.id, "left")).toBeUndefined();
    expect(paneDropAction(state, { type: "tab", tabId: "b" }, one!.id, "left")).toBeUndefined();
    // What tmux closes counts as Terminals closing, for the close confirmation.
    expect(countTerminalsClosing(state, { type: "close", id: tab.id }, () => undefined)).toBe(2);
    expect(countTerminalsClosing(state, { type: "closePane", paneId: one!.id }, () => undefined)).toBe(1);
    for (const action of [
      { type: "closePane", paneId: one!.id },
      { type: "close", id: tab.id },
      { type: "renameTab", id: tab.id, title: "mine" },
      { type: "resizeSplit", tabId: tab.id, path: [], after: 0, fraction: 0.3 },
      { type: "resizePane", direction: "right" },
      { type: "swapPane", direction: "right" },
      { type: "movePane", paneId: one!.id, targetPaneId: two!.id, zone: "center" },
      { type: "moveTabToPane", tabId: tab.id, targetPaneId: "b.1", side: "right" },
      { type: "moveTabToPane", tabId: "b", targetPaneId: one!.id, side: "right" },
    ] satisfies TabsAction[]) {
      expect(tabsReducer(state, action), action.type).toEqual(state);
    }
    // Closing the others keeps the Terminal tmux runs in, and so its windows.
    expect(run(state, { type: "closeOthers", id: tab.id }).tabs.map((tab) => tab.id)).toEqual(["a", tab.id]);
  });

  it("is never saved: tmux view starts again from tmux", () => {
    const state = run(inTmuxView(), { type: "tmuxWindows", paneId: "g", windows: [window(1, "b25d,80x24,0,0,1")] });

    expect(serializeWorkspaceLayout(state).tabs.map((tab) => tab.id)).toEqual(["a", "b"]);
  });
});

describe("tmux view: attaching again after a drop", () => {
  const session = { socket: "/tmp/tmux-1000/default", server: 42, session: 3, created: 1_700_000_000 };
  const windows = [window(1, "c0de,80x24,0,0{40x24,0,0,1,39x24,41,0,2}"), window(2, "b25d,80x24,0,0,3", "logs")];
  const gatewayOf = (state: TabsState) => tabPanes(state.tabs.find((tab) => tab.id === "a")!)[0]!;

  it("brings the tabs back where they were, as the user left them, once and only once", () => {
    let state = run(inTmuxView(),
      { type: "tmuxSession", paneId: "g", session },
      { type: "tmuxWindows", paneId: "g", windows, current: 1 });
    // The user moved the tmux windows' tabs after the other tab, coloured one and focused a pane.
    const first = tmuxTabId("g", 1);
    state = run(state,
      { type: "move", id: "b", to: 1 },
      { type: "setTabColor", id: first, color: "green" },
      { type: "focusPane", paneId: tmuxPaneId("g", 2) },
      { type: "tmuxWindows", paneId: "g", windows });
    expect(state.tabs.map((tab) => tab.id)).toEqual(["a", "b", first, tmuxTabId("g", 2)]);

    const dropped = run(state, { type: "tmuxView", paneId: "g", active: false, resumable: true });
    expect(dropped.tabs.map((tab) => tab.id)).toEqual(["a", "b"]);
    expect(gatewayOf(dropped).tmuxSession).toEqual(session);

    // Meanwhile another tab opened at the end.
    const back = run(dropped,
      { type: "open", tabId: "c", pane: { id: "c.1", kind: "local-terminal" } },
      { type: "activate", id: "a" },
      { type: "tmuxView", paneId: "g", active: true },
      { type: "tmuxWindows", paneId: "g", windows, current: 1 });
    expect(back.tabs.map((tab) => tab.id)).toEqual(["a", "b", first, tmuxTabId("g", 2), "c"]);
    const tab = back.tabs.find(({ id }) => id === first)!;
    expect(tab.color).toBe("green");
    expect(tab.activePaneId).toBe(tmuxPaneId("g", 2));
    // Reported again, the windows stay as they are: no tab twice.
    const again = run(back, { type: "tmuxWindows", paneId: "g", windows });
    expect(again.tabs.map((tab) => tab.id)).toEqual(back.tabs.map((tab) => tab.id));
  });

  it("forgets the session and the tabs once tmux view ended on purpose or could not come back", () => {
    const shown = run(inTmuxView(),
      { type: "tmuxSession", paneId: "g", session },
      { type: "tmuxWindows", paneId: "g", windows });

    const exited = run(shown, { type: "tmuxView", paneId: "g", active: false });
    expect(gatewayOf(exited).tmuxSession).toBeUndefined();

    const dropped = run(shown, { type: "tmuxView", paneId: "g", active: false, resumable: true });
    const notResumed = run(dropped, { type: "tmuxSession", paneId: "g", session: undefined });
    expect(gatewayOf(notResumed).tmuxSession).toBeUndefined();
    // A later tmux view starts afresh, right after its Terminal.
    const later = run(notResumed,
      { type: "move", id: "a", to: 1 },
      { type: "tmuxView", paneId: "g", active: true },
      { type: "tmuxWindows", paneId: "g", windows });
    expect(later.tabs.map((tab) => tab.id)).toEqual(["b", "a", tmuxTabId("g", 1), tmuxTabId("g", 2)]);
    expect(later.tabs.find((tab) => tab.id === tmuxTabId("g", 1))!.activePaneId).toBe(tmuxPaneId("g", 1));
  });

  it("saves the session with its Terminal, so a restarted app attaches to it again", () => {
    const state = run(inTmuxView(), { type: "tmuxSession", paneId: "g", session });

    const saved = serializeWorkspaceLayout(state).tabs[0]!.layout;
    expect(saved).toMatchObject({ type: "pane", pane: { id: "g", tmuxSession: session } });
  });
});
