import { describe, expect, it } from "vitest";
import { groupTabsByHost } from "./tab-groups";
import type { Host } from "@/lib/ipc/hosts";
import type { PaneDirection } from "./pane-layout";
import {
  activePane,
  activeTab,
  connectedHosts,
  canSplit,
  countTerminalsClosing,
  durableTerminalsClosing,
  emptyTabs,
  reconnectingHosts,
  startupTabs,
  newPane,
  tabPanes,
  tabHue,
  tabsReducer,
  tabDurableState,
  tabStatus,
  tabTitle,
  type CloseAction,
  type Pane,
  type Tab,
  type TabsState,
} from "./tabs";

const host = (id: string, name = id): Host => ({
  id,
  name,
  address: "10.0.0.5",
  port: 22,
  user: "deploy",
  auth: { type: "password" },
  jumpHost: null,
  groupId: null,
  forwards: [],
});

const local = (id: string): Pane => ({ id, kind: "local-terminal" });
const remote = (id: string, on: Host, status: Pane["status"] = "connecting"): Pane => ({
  id,
  kind: "remote-terminal",
  host: on,
  status,
});
const tab = (id: string, panes: Pane[] = [local(`${id}.1`)]): Tab => ({
  id,
  layout: panes.length === 1
    ? { type: "pane", pane: panes[0]! }
    : {
        type: "split",
        orientation: "horizontal",
        children: panes.map((pane) => ({ ratio: 1 / panes.length, layout: { type: "pane", pane } })),
      },
  activePaneId: panes[0]!.id,
});

function withTabs(ids: string[], activeId: string): TabsState {
  return { tabs: ids.map((id) => tab(id)), activeId };
}

const ids = (state: TabsState) => state.tabs.map((t) => t.id);
const paneIds = (state: TabsState, tabId: string) =>
  state.tabs.filter((t) => t.id === tabId).flatMap(tabPanes).map((p) => p.id);

describe("groupTabsByHost", () => {
  it("groups tabs with the same Host ID at the first member's position", () => {
    const web = host("web", "Production");
    const db = host("db", "Production");
    const first = tab("first", [remote("web.1", web), remote("web.2", web)]);
    const localTab = tab("local");
    const dbTab = tab("db", [remote("db.1", db)]);
    const sftpTab = tab("sftp", [{ kind: "sftp", id: "files", host: web }]);
    const mixed = tab("mixed", [remote("web.3", web), remote("db.2", db)]);

    expect(groupTabsByHost([first, localTab, dbTab, sftpTab, mixed])).toEqual([
      { type: "host", host: web, tabs: [first, sftpTab] },
      { type: "tab", tab: localTab },
      { type: "tab", tab: dbTab },
      { type: "tab", tab: mixed },
    ]);
  });
});

describe("tabsReducer: tabs", () => {
  it("opens a pane in a new tab at the end and focuses it", () => {
    const state = tabsReducer(withTabs(["a"], "a"), { type: "open", tabId: "b", pane: local("b.1") });
    expect(ids(state)).toEqual(["a", "b"]);
    expect(state.activeId).toBe("b");
    expect(state.tabs[1]).toEqual(tab("b", [local("b.1")]));
  });

  it("duplicates a remote Terminal in a new tab on the same Host", () => {
    const web = host("web");
    const source = tab("remote", [{ ...remote("original", web, "connected"), title: "shell title" }]);
    const state = tabsReducer({ tabs: [source], activeId: source.id }, {
      type: "duplicateTab", id: source.id, tabId: "copy", paneIds: ["new-shell"],
    });

    expect(state).toEqual({
      tabs: [source, tab("copy", [remote("new-shell", web)])],
      activeId: "copy",
      tabHistory: ["remote"],
    });
  });

  it("duplicates the full split and focused position of a maximized tab", () => {
    const web = host("web");
    const db = host("db");
    const source: Tab = {
      id: "work",
      layout: {
        type: "split", orientation: "horizontal", children: [
          { ratio: 0.7, layout: { type: "pane", pane: remote("web", web, "connected") } },
          { ratio: 0.3, layout: {
            type: "split", orientation: "vertical", children: [
              { ratio: 0.25, layout: { type: "pane", pane: local("local") } },
              { ratio: 0.75, layout: {
                type: "pane", pane: { ...remote("db", db, "disconnected"), restoreConnection: "manual" },
              } },
            ],
          } },
        ],
      },
      activePaneId: "db",
      paneMaximized: true,
      customTitle: "Work",
      color: "blue",
      locked: true,
    };
    const other = tab("other");
    const state = tabsReducer({ tabs: [source, other], activeId: other.id }, {
      type: "duplicateTab", id: source.id, tabId: "copy", paneIds: ["copy-web", "copy-local", "copy-db"],
    });

    expect(ids(state)).toEqual(["work", "copy", "other"]);
    expect(state.activeId).toBe("copy");
    expect(state.tabs[0]).toBe(source);
    expect(state.tabs[1]).toEqual({
      id: "copy",
      layout: {
        type: "split", orientation: "horizontal", children: [
          { ratio: 0.7, layout: { type: "pane", pane: remote("copy-web", web) } },
          { ratio: 0.3, layout: {
            type: "split", orientation: "vertical", children: [
              { ratio: 0.25, layout: { type: "pane", pane: local("copy-local") } },
              { ratio: 0.75, layout: { type: "pane", pane: remote("copy-db", db) } },
            ],
          } },
        ],
      },
      activePaneId: "copy-db",
      customTitle: "Work",
      color: "blue",
    });
  });

  it("does not duplicate tabs with a singleton pane, even in a split", () => {
    const source = tab("prefs", [{ id: "settings", kind: "settings" }, local("shell")]);
    const state = { tabs: [source], activeId: source.id };

    expect(tabsReducer(state, {
      type: "duplicateTab", id: source.id, tabId: "copy", paneIds: ["copy-settings", "copy-shell"],
    })).toBe(state);
  });

  it("opening Settings again focuses the open Settings tab instead of adding a second", () => {
    const settings = (id: string): Pane => ({ id, kind: "settings" });
    const opened = tabsReducer(withTabs(["a"], "a"), { type: "open", tabId: "s1", pane: settings("s1.1") });
    const back = tabsReducer(opened, { type: "activate", id: "a" });
    const again = tabsReducer(back, { type: "open", tabId: "s2", pane: settings("s2.1") });
    expect(ids(again)).toEqual(["a", "s1"]);
    expect(again.activeId).toBe("s1");
  });

  it("opening Home again focuses the open Home tab instead of adding a second", () => {
    const home = (id: string): Pane => ({ id, kind: "home" });
    const opened = tabsReducer(withTabs(["a"], "a"), { type: "open", tabId: "h1", pane: home("h1.1") });
    const back = tabsReducer(opened, { type: "activate", id: "a" });
    const again = tabsReducer(back, { type: "open", tabId: "h2", pane: home("h2.1") });
    expect(ids(again)).toEqual(["a", "h1"]);
    expect(again.activeId).toBe("h1");
  });

  it("does not split beside Home or SFTP", () => {
    for (const kind of ["home", "sftp"] as const) {
      const pane = kind === "home" ? ({ id: "x.1", kind } as Pane) : newPane({ kind, host: host("h") }, "x.1");
      const state: TabsState = { tabs: [tab("x", [pane])], activeId: "x" };
      expect(canSplit(state.tabs[0]!)).toBe(false);
      expect(tabsReducer(state, { type: "split", orientation: "horizontal", pane: local("x.2") })).toBe(state);
    }
    expect(canSplit(tab("a"))).toBe(true);
  });

  it("opens one Port forwards tab per Host, focusing the open one", () => {
    const forwards = (id: string, on: Host): Pane => ({ id, kind: "port-forwards", host: on });
    const [web, db] = [host("web"), host("db")];
    let state = tabsReducer(withTabs(["a"], "a"), { type: "open", tabId: "f1", pane: forwards("f1.1", web) });
    state = tabsReducer(state, { type: "open", tabId: "f2", pane: forwards("f2.1", db) });
    state = tabsReducer(state, { type: "activate", id: "a" });
    state = tabsReducer(state, { type: "open", tabId: "f3", pane: forwards("f3.1", web) });
    expect(ids(state)).toEqual(["a", "f1", "f2"]);
    expect(state.activeId).toBe("f1");
  });

  it("overrides the Host hue for just the colored tab and restores the Host hue when cleared", () => {
    const web = host("web");
    const state: TabsState = { tabs: [tab("a", [remote("a.1", web)]), tab("b", [remote("b.1", web)])], activeId: "a" };
    expect(tabHue(state.tabs[0]!)).toBe("green");

    const colored = tabsReducer(state, { type: "setTabColor", id: "a", color: "cyan" });
    expect(tabHue(colored.tabs[0]!)).toBe("cyan");
    expect(tabHue(colored.tabs[1]!)).toBe("green");

    const cleared = tabsReducer(colored, { type: "setTabColor", id: "a", color: undefined });
    expect(tabHue(cleared.tabs[0]!)).toBe("green");
  });

  it("turns a tab's notifications on and off one at a time, and copies them to a duplicate", () => {
    const state = withTabs(["a", "b"], "a");
    const finish = tabsReducer(state, { type: "setTabNotify", id: "a", event: "finish", on: true });
    const both = tabsReducer(finish, { type: "setTabNotify", id: "a", event: "output", on: true });
    expect(both.tabs[0]!.notify).toEqual({ finish: true, output: true });
    expect(both.tabs[1]!.notify).toBeUndefined();

    const outputOnly = tabsReducer(both, { type: "setTabNotify", id: "a", event: "finish", on: false });
    expect(outputOnly.tabs[0]!.notify).toEqual({ output: true });
    const none = tabsReducer(outputOnly, { type: "setTabNotify", id: "a", event: "output", on: false });
    expect(none.tabs[0]!.notify).toBeUndefined();

    const copied = tabsReducer(outputOnly, { type: "duplicateTab", id: "a", tabId: "copy", paneIds: ["copy.1"] });
    expect(copied.tabs.find((tab) => tab.id === "copy")!.notify).toEqual({ output: true });
  });

  it("takes the current saved Host hue, including when it is cleared", () => {
    const web = host("web");
    const webTab = tab("web", [remote("web.1", { ...web, color: "cyan" })]);
    expect(tabHue(webTab)).toBe("cyan");
    expect(tabHue(webTab, { ...web, color: "magenta" })).toBe("magenta");
    expect(tabHue({ ...webTab, color: "red" }, web)).toBe("red");
    expect(tabHue(webTab, web)).toBe("green");
  });

  it("protects a locked tab from direct, keyboard and bulk closes until it is unlocked", () => {
    const state = tabsReducer(withTabs(["a", "b", "c", "d"], "b"), { type: "setTabLocked", id: "b", locked: true });
    expect(tabsReducer(state, { type: "close", id: "b" })).toBe(state);
    expect(tabsReducer(state, { type: "closePane", paneId: "b.1" })).toBe(state);
    expect(ids(tabsReducer(state, { type: "closeOthers", id: "c" }))).toEqual(["b", "c"]);
    expect(ids(tabsReducer(state, { type: "closeRight", id: "a" }))).toEqual(["a", "b"]);

    const unlocked = tabsReducer(state, { type: "setTabLocked", id: "b", locked: false });
    expect(tabsReducer(unlocked, { type: "close", id: "b" })).toEqual(withTabs(["a", "c", "d"], "c"));
  });

  it("can close a pane in a locked split tab until only one pane remains", () => {
    const split: TabsState = { tabs: [tab("a", [local("a.1"), local("a.2")])], activeId: "a" };
    const locked = tabsReducer(split, { type: "setTabLocked", id: "a", locked: true });
    const single = tabsReducer(locked, { type: "closePane", paneId: "a.2" });
    expect(paneIds(single, "a")).toEqual(["a.1"]);
    expect(tabsReducer(single, { type: "closePane", paneId: "a.1" })).toBe(single);
  });

  it("closing the active tab focuses the tab to its right, like a browser", () => {
    const state = tabsReducer(withTabs(["a", "b", "c"], "b"), { type: "close", id: "b" });
    expect(state).toEqual(withTabs(["a", "c"], "c"));
  });

  it("closing the last tab in the strip focuses the one before it", () => {
    const state = tabsReducer(withTabs(["a", "b", "c"], "c"), { type: "close", id: "c" });
    expect(state).toEqual(withTabs(["a", "b"], "b"));
  });

  it("closing a background tab keeps the current focus", () => {
    const state = tabsReducer(withTabs(["a", "b", "c"], "c"), { type: "close", id: "a" });
    expect(state).toEqual(withTabs(["b", "c"], "c"));
  });

  it("closing the only tab leaves nothing active", () => {
    expect(tabsReducer(withTabs(["a"], "a"), { type: "close", id: "a" })).toEqual(emptyTabs);
  });

  it("ignores closing a tab that is not open", () => {
    const state = withTabs(["a"], "a");
    expect(tabsReducer(state, { type: "close", id: "zzz" })).toBe(state);
  });

  it("activates a tab by id, ignoring unknown ids", () => {
    expect(tabsReducer(withTabs(["a", "b"], "a"), { type: "activate", id: "b" }).activeId).toBe("b");
    const state = withTabs(["a", "b"], "a");
    expect(tabsReducer(state, { type: "activate", id: "zzz" })).toBe(state);
  });

  it("cycles through tabs and wraps around at both ends", () => {
    const state = withTabs(["a", "b", "c"], "c");
    expect(tabsReducer(state, { type: "cycle", step: 1 }).activeId).toBe("a");
    expect(tabsReducer(state, { type: "cycle", step: -1 }).activeId).toBe("b");
    expect(tabsReducer(withTabs(["a", "b"], "a"), { type: "cycle", step: -1 }).activeId).toBe("b");
  });

  it("does nothing when cycling with no tabs", () => {
    expect(tabsReducer(emptyTabs, { type: "cycle", step: 1 })).toBe(emptyTabs);
  });

  it("moves a dragged tab to a new position, keeping it active", () => {
    const state = withTabs(["a", "b", "c", "d"], "a");
    expect(ids(tabsReducer(state, { type: "move", id: "a", to: 2 }))).toEqual(["b", "c", "a", "d"]);
    expect(ids(tabsReducer(state, { type: "move", id: "d", to: 0 }))).toEqual(["d", "a", "b", "c"]);
    expect(tabsReducer(state, { type: "move", id: "a", to: 2 }).activeId).toBe("a");
  });

  it("clamps a move past either end and ignores unknown or unmoved tabs", () => {
    const state = withTabs(["a", "b", "c"], "a");
    expect(ids(tabsReducer(state, { type: "move", id: "a", to: 99 }))).toEqual(["b", "c", "a"]);
    expect(ids(tabsReducer(state, { type: "move", id: "c", to: -5 }))).toEqual(["c", "a", "b"]);
    expect(tabsReducer(state, { type: "move", id: "zzz", to: 0 })).toBe(state);
    expect(tabsReducer(state, { type: "move", id: "b", to: 1 })).toBe(state);
  });
});

describe("tabsReducer: splits", () => {
  it("splits the active pane, placing the new pane after it and focusing it", () => {
    const state = tabsReducer(withTabs(["a"], "a"), {
      type: "split",
      orientation: "vertical",
      pane: local("a.2"),
    });
    expect(paneIds(state, "a")).toEqual(["a.1", "a.2"]);
    expect(state.tabs[0]).toMatchObject({ activePaneId: "a.2", layout: { type: "split", orientation: "vertical" } });
  });

  it("splits right and then down within the selected pane, keeping the right pane full height", () => {
    let state = tabsReducer(withTabs(["a"], "a"), { type: "split", orientation: "horizontal", pane: local("a.2") });
    state = tabsReducer(state, { type: "focusPane", paneId: "a.1" });
    state = tabsReducer(state, { type: "split", orientation: "vertical", pane: local("a.3") });
    expect(paneIds(state, "a")).toEqual(["a.1", "a.3", "a.2"]);
    expect(state.tabs[0]).toMatchObject({
      activePaneId: "a.3",
      layout: {
        type: "split",
        orientation: "horizontal",
        children: [
          {
            ratio: 0.5,
            layout: {
              type: "split",
              orientation: "vertical",
              children: [
                { ratio: 0.5, layout: { type: "pane", pane: { id: "a.1" } } },
                { ratio: 0.5, layout: { type: "pane", pane: { id: "a.3" } } },
              ],
            },
          },
          { ratio: 0.5, layout: { type: "pane", pane: { id: "a.2" } } },
        ],
      },
    });
  });

  it("does nothing when splitting with no tab open", () => {
    expect(tabsReducer(emptyTabs, { type: "split", orientation: "horizontal", pane: local("x") })).toBe(emptyTabs);
  });

  it("allows eight panes and rejects a ninth even when targeting another pane", () => {
    let state = withTabs(["a"], "a");
    for (let index = 2; index <= 8; index++) {
      state = tabsReducer(state, {
        type: "split",
        paneId: "a.1",
        orientation: index % 2 === 0 ? "horizontal" : "vertical",
        pane: local(`a.${index}`),
      });
    }
    expect(paneIds(state, "a")).toEqual(["a.1", "a.8", "a.7", "a.6", "a.5", "a.4", "a.3", "a.2"]);
    expect(canSplit(state.tabs[0]!, "a.1")).toBe(false);
    expect(tabsReducer(state, { type: "split", paneId: "a.1", orientation: "horizontal", pane: local("a.9") })).toBe(state);
  });

  it("promotes the remaining sibling after closing a nested split", () => {
    let state = withTabs(["a"], "a");
    state = tabsReducer(state, { type: "split", orientation: "horizontal", pane: local("a.2") });
    const before = state.tabs[0]?.layout;
    state = tabsReducer(state, { type: "split", orientation: "vertical", pane: local("a.3") });
    state = tabsReducer(state, { type: "closePane", paneId: "a.3" });
    expect(state.tabs[0]?.layout).toEqual(before);
    expect(state.tabs[0]?.activePaneId).toBe("a.2");
    state = tabsReducer(state, { type: "closePane", paneId: "a.2" });
    expect(state).toEqual(withTabs(["a"], "a"));
  });

  it("focusing a pane also brings its tab to the front", () => {
    const state: TabsState = { tabs: [tab("a"), tab("b", [local("b.1"), local("b.2")])], activeId: "a" };
    const next = tabsReducer(state, { type: "focusPane", paneId: "b.2" });
    expect(next.activeId).toBe("b");
    expect(next.tabs[1]?.activePaneId).toBe("b.2");
    expect(tabsReducer(state, { type: "focusPane", paneId: "zzz" })).toBe(state);
  });

  it("temporarily maximizes the focused pane and restores the original split", () => {
    const state = tabsReducer(withTabs(["a"], "a"), { type: "split", orientation: "horizontal", pane: local("a.2") });
    const maximized = tabsReducer(state, { type: "toggleMaximizePane" });
    expect(maximized.tabs[0]).toMatchObject({ activePaneId: "a.2", paneMaximized: true });
    expect(maximized.tabs[0]?.layout).toBe(state.tabs[0]?.layout);
    expect(tabsReducer(maximized, { type: "toggleMaximizePane" })).toEqual(state);
  });

  it.each([
    { type: "split", orientation: "vertical", pane: local("a.4") },
    { type: "closePane", paneId: "a.3" },
    { type: "closePane", paneId: "a.1" },
    { type: "focusPane", paneId: "a.1" },
    { type: "cyclePane", step: 1 },
  ] as const)("restores the layout when changing panes with $type", (action) => {
    let state = withTabs(["a"], "a");
    state = tabsReducer(state, { type: "split", orientation: "horizontal", pane: local("a.2") });
    state = tabsReducer(state, { type: "split", orientation: "vertical", pane: local("a.3") });
    const maximized = tabsReducer(state, { type: "toggleMaximizePane" });
    expect(tabsReducer(maximized, action)).toEqual(tabsReducer(state, action));
  });

  it("ignores maximize when only one pane is open", () => {
    const state = withTabs(["a"], "a");
    expect(tabsReducer(state, { type: "toggleMaximizePane" })).toBe(state);
  });

  it("cycles focus through the active tab's panes", () => {
    let state = withTabs(["a"], "a");
    state = tabsReducer(state, { type: "split", orientation: "horizontal", pane: local("a.2") });
    state = tabsReducer(state, { type: "split", paneId: "a.1", orientation: "vertical", pane: local("a.3") });
    expect(tabsReducer(state, { type: "cyclePane", step: 1 }).tabs[0]?.activePaneId).toBe("a.2");
    expect(tabsReducer(state, { type: "cyclePane", step: -1 }).tabs[0]?.activePaneId).toBe("a.1");
    state = tabsReducer(state, { type: "cyclePane", step: 1 });
    expect(tabsReducer(state, { type: "cyclePane", step: 1 }).tabs[0]?.activePaneId).toBe("a.1");
  });

  it("closing a pane focuses its neighbour and keeps the tab", () => {
    const state: TabsState = {
      tabs: [{ ...tab("a", [local("a.1"), local("a.2"), local("a.3")]), activePaneId: "a.2" }],
      activeId: "a",
    };
    const next = tabsReducer(state, { type: "closePane", paneId: "a.2" });
    expect(paneIds(next, "a")).toEqual(["a.1", "a.3"]);
    expect(next.tabs[0]?.activePaneId).toBe("a.3");
  });

  it("closing a background pane keeps the focused one", () => {
    const state: TabsState = { tabs: [tab("a", [local("a.1"), local("a.2")])], activeId: "a" };
    expect(tabsReducer(state, { type: "closePane", paneId: "a.2" }).tabs[0]?.activePaneId).toBe("a.1");
  });

  it("closing a tab's last pane closes the tab", () => {
    const state = withTabs(["a", "b"], "b");
    expect(tabsReducer(state, { type: "closePane", paneId: "b.1" })).toEqual(withTabs(["a"], "a"));
  });
});

describe("tabsReducer: pane swaps", () => {
  function nestedSplit(): TabsState {
    let state = withTabs(["a"], "a");
    state = tabsReducer(state, { type: "split", orientation: "horizontal", pane: local("a.2") });
    state = tabsReducer(state, { type: "split", orientation: "vertical", pane: local("a.3") });
    return tabsReducer(state, { type: "resizeSplit", tabId: "a", path: [1], after: 0, fraction: 0.25 });
  }

  it("swaps right with the pane sharing the most edge in a nested split, keeping focus and proportions", () => {
    const state = tabsReducer(nestedSplit(), { type: "focusPane", paneId: "a.1" });
    const swapped = tabsReducer(state, { type: "swapPane", direction: "right" });
    expect(paneIds(swapped, "a")).toEqual(["a.3", "a.2", "a.1"]);
    expect(swapped.tabs[0]).toMatchObject({
      activePaneId: "a.1",
      layout: {
        orientation: "horizontal",
        children: [
          { ratio: 0.5 },
          {
            ratio: 0.5,
            layout: {
              orientation: "vertical",
              children: [{ ratio: 0.25 }, { ratio: 0.75 }],
            },
          },
        ],
      },
    });
  });

  it.each([
    { paneId: "a.2", direction: "left", order: ["a.2", "a.1", "a.3"] },
    { paneId: "a.2", direction: "down", order: ["a.1", "a.3", "a.2"] },
    { paneId: "a.3", direction: "up", order: ["a.1", "a.3", "a.2"] },
  ] as const)("swaps $direction and keeps the same Terminal focused", ({ paneId, direction, order }) => {
    const state = tabsReducer(nestedSplit(), { type: "focusPane", paneId });
    const swapped = tabsReducer(state, { type: "swapPane", direction });
    expect(paneIds(swapped, "a")).toEqual(order);
    expect(swapped.tabs[0]?.activePaneId).toBe(paneId);
  });

  it.each([
    { paneId: "a.1", direction: "left" },
    { paneId: "a.3", direction: "right" },
    { paneId: "a.2", direction: "up" },
    { paneId: "a.3", direction: "down" },
  ] as const)("ignores swaps $direction at the edge of the tab", ({ paneId, direction }) => {
    const state = tabsReducer(nestedSplit(), { type: "focusPane", paneId });
    expect(tabsReducer(state, { type: "swapPane", direction })).toBe(state);
  });
});

describe("tabsReducer: resizing the focused pane by keyboard", () => {
  const ratios = (state: TabsState) => {
    const layout = state.tabs[0]!.layout;
    return layout.type === "split" ? layout.children.map((child) => child.ratio) : [];
  };
  const two = (): TabsState => ({ tabs: [tab("a", [local("a.1"), local("a.2")])], activeId: "a" });
  const press = (state: TabsState, direction: PaneDirection, times = 1) => {
    for (let i = 0; i < times; i++) state = tabsReducer(state, { type: "resizePane", direction });
    return state;
  };

  const expectRatios = (state: TabsState, expected: number[]) => {
    const actual = ratios(state);
    expect(actual).toHaveLength(expected.length);
    expected.forEach((ratio, index) => expect(actual[index]).toBeCloseTo(ratio, 9));
  };

  it("moves the divider on the focused pane's side by a twentieth of the tab", () => {
    expectRatios(press(two(), "right"), [0.55, 0.45]);
    expectRatios(press(two(), "left"), [0.45, 0.55]);
  });

  it("moves the divider on the other side when the pane is at the tab's edge that way", () => {
    const right = tabsReducer(two(), { type: "focusPane", paneId: "a.2" });
    expectRatios(press(right, "right"), [0.55, 0.45]);
    expectRatios(press(right, "left"), [0.45, 0.55]);
  });

  it("steps by the same share of the tab whatever the split's size", () => {
    const three: TabsState = { tabs: [tab("a", [local("a.1"), local("a.2"), local("a.3")])], activeId: "a" };
    expectRatios(press(three, "right"), [1 / 3 + 0.05, 1 / 3 - 0.05, 1 / 3]);
  });

  it("picks the split running that way in a nested layout", () => {
    // a.1 | (a.2 over a.3), a.2 a quarter of the height.
    let state = withTabs(["a"], "a");
    state = tabsReducer(state, { type: "split", orientation: "horizontal", pane: local("a.2") });
    state = tabsReducer(state, { type: "split", orientation: "vertical", pane: local("a.3") });
    state = tabsReducer(state, { type: "resizeSplit", tabId: "a", path: [1], after: 0, fraction: 0.25 });
    state = tabsReducer(state, { type: "focusPane", paneId: "a.2" });
    const nested = (state: TabsState) => {
      const layout = state.tabs[0]!.layout;
      const right = layout.type === "split" ? layout.children[1]!.layout : layout;
      return right.type === "split" ? right.children.map((child) => child.ratio) : [];
    };

    const down = press(state, "down");
    expect(ratios(down)).toEqual([0.5, 0.5]);
    expect(nested(down)[0]).toBeCloseTo(0.3, 9);
    const right = press(state, "right");
    expectRatios(right, [0.55, 0.45]);
    expect(nested(right)).toEqual([0.25, 0.75]);
  });

  it("stops before a pane gets narrower than a tenth of the tab", () => {
    const grown = press(two(), "right", 20);
    expectRatios(grown, [0.9, 0.1]);
    expect(press(grown, "right")).toBe(grown);
    expectRatios(press(grown, "left"), [0.85, 0.15]);
  });

  it("never pushes back a divider already past the limit, only lets it move away from it", () => {
    const narrow = tabsReducer(two(), { type: "resizeSplit", tabId: "a", path: [], after: 0, fraction: 0.05 });
    expect(press(narrow, "left")).toBe(narrow);
    expectRatios(press(narrow, "right"), [0.1, 0.9]);
  });

  it("does nothing with no divider that way, a single pane, or a maximized pane", () => {
    const sideBySide = two();
    expect(press(sideBySide, "up")).toBe(sideBySide);
    const single = withTabs(["a"], "a");
    expect(press(single, "right")).toBe(single);
    const maximized = tabsReducer(two(), { type: "toggleMaximizePane" });
    expect(press(maximized, "right")).toBe(maximized);
  });

  it("resizes only the active tab", () => {
    const state: TabsState = { tabs: [tab("a", [local("a.1"), local("a.2")]), tab("b", [local("b.1"), local("b.2")])], activeId: "b" };
    const resized = press(state, "right");
    expect(resized.tabs[0]).toBe(state.tabs[0]);
    expect(resized.tabs[1]!.layout).toMatchObject({ children: [{ ratio: 0.55 }, { ratio: expect.closeTo(0.45, 9) }] });
  });
});

describe("tabsReducer: dragging a pane onto another", () => {
  // a.1 | a.2 | a.3, a.1 focused.
  const three = (): TabsState => ({ tabs: [tab("a", [local("a.1"), local("a.2"), local("a.3")])], activeId: "a" });

  it("puts the pane to the left of the target as a sibling, sharing the target's space", () => {
    const moved = tabsReducer(three(), { type: "movePane", paneId: "a.3", targetPaneId: "a.1", zone: "left" });
    expect(paneIds(moved, "a")).toEqual(["a.3", "a.1", "a.2"]);
    expect(moved.tabs[0]).toMatchObject({
      activePaneId: "a.3",
      layout: { orientation: "horizontal", children: [{ ratio: 0.25 }, { ratio: 0.25 }, { ratio: 0.5 }] },
    });
  });

  it("puts the pane to the right of the target", () => {
    const moved = tabsReducer(three(), { type: "movePane", paneId: "a.1", targetPaneId: "a.2", zone: "right" });
    expect(paneIds(moved, "a")).toEqual(["a.2", "a.1", "a.3"]);
    expect(moved.tabs[0]).toMatchObject({
      layout: { orientation: "horizontal", children: [{ ratio: 0.25 }, { ratio: 0.25 }, { ratio: 0.5 }] },
    });
  });

  it.each([
    { zone: "up", order: ["a.3", "a.2"] },
    { zone: "down", order: ["a.2", "a.3"] },
  ] as const)("splits the target top to bottom when dropped $zone", ({ zone, order }) => {
    const moved = tabsReducer(three(), { type: "movePane", paneId: "a.3", targetPaneId: "a.2", zone });
    expect(moved.tabs[0]!.layout).toEqual({
      type: "split",
      orientation: "horizontal",
      children: [
        { ratio: 0.5, layout: { type: "pane", pane: local("a.1") } },
        {
          ratio: 0.5,
          layout: {
            type: "split",
            orientation: "vertical",
            children: order.map((id) => ({ ratio: 0.5, layout: { type: "pane", pane: local(id) } })),
          },
        },
      ],
    });
    expect(moved.tabs[0]!.activePaneId).toBe("a.3");
  });

  it("swaps the two panes when dropped in the middle, keeping proportions", () => {
    const state = tabsReducer(three(), { type: "resizeSplit", tabId: "a", path: [], after: 0, fraction: 0.25 });
    const swapped = tabsReducer(state, { type: "movePane", paneId: "a.1", targetPaneId: "a.3", zone: "center" });
    expect(paneIds(swapped, "a")).toEqual(["a.3", "a.2", "a.1"]);
    expect(swapped.tabs[0]!.layout).toMatchObject({ children: [{ ratio: 1 / 6 }, { ratio: 0.5 }, { ratio: 1 / 3 }] });
    expect(swapped.tabs[0]!.activePaneId).toBe("a.1");
  });

  it("ends a maximized view", () => {
    const state = tabsReducer(three(), { type: "toggleMaximizePane" });
    const moved = tabsReducer(state, { type: "movePane", paneId: "a.1", targetPaneId: "a.2", zone: "down" });
    expect(moved.tabs[0]!.paneMaximized).toBeUndefined();
  });

  it("ignores a drop onto the pane itself or onto a pane of another tab", () => {
    const state: TabsState = { ...three(), tabs: [...three().tabs, tab("b")] };
    expect(tabsReducer(state, { type: "movePane", paneId: "a.1", targetPaneId: "a.1", zone: "left" })).toBe(state);
    expect(tabsReducer(state, { type: "movePane", paneId: "a.1", targetPaneId: "b.1", zone: "left" })).toBe(state);
  });
});

describe("tabsReducer: dragging a tab onto a pane", () => {
  it("splits the target pane with the tab's layout and closes the dragged tab", () => {
    const state: TabsState = { tabs: [tab("a", [local("a.1"), local("a.2")]), tab("b", [local("b.1"), local("b.2")])], activeId: "a" };
    const focused = tabsReducer(state, { type: "focusPane", paneId: "b.2" });
    const moved = tabsReducer({ ...focused, activeId: "a" }, { type: "moveTabToPane", tabId: "b", targetPaneId: "a.2", side: "down" });
    expect(ids(moved)).toEqual(["a"]);
    expect(moved.activeId).toBe("a");
    expect(moved.tabs[0]).toMatchObject({ activePaneId: "b.2" });
    expect(moved.tabs[0]!.layout).toEqual({
      type: "split",
      orientation: "horizontal",
      children: [
        { ratio: 0.5, layout: { type: "pane", pane: local("a.1") } },
        {
          ratio: 0.5,
          layout: {
            type: "split",
            orientation: "vertical",
            children: [
              { ratio: 0.5, layout: { type: "pane", pane: local("a.2") } },
              { ratio: 0.5, layout: focused.tabs[1]!.layout },
            ],
          },
        },
      ],
    });
  });

  it("puts a one-pane tab beside the target in the same row", () => {
    const state: TabsState = { tabs: [tab("a", [local("a.1"), local("a.2")]), tab("b")], activeId: "a" };
    const moved = tabsReducer(state, { type: "moveTabToPane", tabId: "b", targetPaneId: "a.1", side: "left" });
    expect(paneIds(moved, "a")).toEqual(["b.1", "a.1", "a.2"]);
    expect(moved.tabs[0]!.layout).toMatchObject({ orientation: "horizontal", children: [{ ratio: 0.25 }, { ratio: 0.25 }, { ratio: 0.5 }] });
  });

  it("refuses a drop that would pass the tab's pane limit", () => {
    const five = Array.from({ length: 5 }, (_, at) => local(`a.${at + 1}`));
    const four = Array.from({ length: 4 }, (_, at) => local(`b.${at + 1}`));
    const state: TabsState = { tabs: [tab("a", five), tab("b", four)], activeId: "a" };
    expect(tabsReducer(state, { type: "moveTabToPane", tabId: "b", targetPaneId: "a.1", side: "right" })).toBe(state);
    const three: TabsState = { tabs: [tab("a", five), tab("b", four.slice(0, 3))], activeId: "a" };
    expect(paneIds(tabsReducer(three, { type: "moveTabToPane", tabId: "b", targetPaneId: "a.1", side: "right" }), "a"))
      .toHaveLength(8);
  });

  it("refuses its own tab, a locked tab, and panes that cannot share a tab", () => {
    const web = host("web");
    const state: TabsState = {
      tabs: [
        tab("a", [local("a.1"), local("a.2")]),
        { ...tab("locked"), locked: true },
        tab("sftp", [{ id: "files", kind: "sftp", host: web }]),
        tab("home", [{ id: "home", kind: "home" }]),
      ],
      activeId: "a",
    };
    for (const tabId of ["a", "locked", "sftp", "home"]) {
      expect(tabsReducer(state, { type: "moveTabToPane", tabId, targetPaneId: "a.1", side: "left" })).toBe(state);
    }
    expect(tabsReducer(state, { type: "moveTabToPane", tabId: "a", targetPaneId: "files", side: "left" })).toBe(state);
  });
});

describe("tabsReducer: focus by direction", () => {
  // ┌─────┬─────┐
  // │     │ a.2 │
  // │ a.1 ├─────┤
  // │     │ a.3 │
  // └─────┴─────┘
  function threePanes(): TabsState {
    let state = withTabs(["a"], "a");
    state = tabsReducer(state, { type: "split", orientation: "horizontal", pane: local("a.2") });
    return tabsReducer(state, { type: "split", orientation: "vertical", pane: local("a.3") });
  }
  const focused = (state: TabsState) => activeTab(state)?.activePaneId;
  const move = (state: TabsState, direction: PaneDirection) => tabsReducer(state, { type: "focusPaneInDirection", direction });

  it.each([
    ["a.3", "up", "a.2"],
    ["a.2", "down", "a.3"],
    ["a.2", "left", "a.1"],
    ["a.3", "left", "a.1"],
  ] as const)("moves focus from %s %s to %s", (from, direction, to) => {
    const state = tabsReducer(threePanes(), { type: "focusPane", paneId: from });
    expect(focused(move(state, direction))).toBe(to);
  });

  it("goes back to the pane it came from when the way back is an even tie", () => {
    let state = tabsReducer(threePanes(), { type: "focusPane", paneId: "a.3" });
    state = move(state, "left");
    expect(focused(state)).toBe("a.1");
    expect(focused(move(state, "right"))).toBe("a.3");
    state = tabsReducer(state, { type: "focusPane", paneId: "a.2" });
    state = move(state, "left");
    expect(focused(move(state, "right"))).toBe("a.2");
  });

  it.each(["up", "down", "left"] as const)("does nothing %s at the tab's edge", (direction) => {
    const state = tabsReducer(threePanes(), { type: "focusPane", paneId: "a.1" });
    expect(move(state, direction)).toBe(state);
  });

  it("does nothing in a tab with one pane or with no tab open", () => {
    const single = withTabs(["a"], "a");
    expect(move(single, "right")).toBe(single);
    expect(move(emptyTabs, "right")).toBe(emptyTabs);
  });

  it("only moves within the active tab", () => {
    const state = tabsReducer(tabsReducer(threePanes(), { type: "open", tabId: "b", pane: local("b.1") }), { type: "focusPane", paneId: "a.1" });
    const other = tabsReducer(state, { type: "activate", id: "b" });
    expect(move(other, "right")).toBe(other);
  });

  it("while a pane is maximized, moves by the full layout and restores it", () => {
    const state = tabsReducer(threePanes(), { type: "toggleMaximizePane" });
    expect(activeTab(state)).toMatchObject({ activePaneId: "a.3", paneMaximized: true });
    const moved = move(state, "up");
    expect(activeTab(moved)).toMatchObject({ activePaneId: "a.2", paneMaximized: undefined });
    expect(activeTab(moved)?.layout).toBe(activeTab(state)?.layout);
  });

  it("while a pane is maximized, stays maximized at the tab's edge", () => {
    const state = tabsReducer(threePanes(), { type: "toggleMaximizePane" });
    expect(move(state, "right")).toBe(state);
  });
});

describe("tabsReducer: focus by pane number", () => {
  // ┌─────┬─────┐
  // │ a.1 │ a.3 │  a.3 was split off a.1, then a.2 off a.1 downwards:
  // ├─────┤     │  layout order reads a.1, a.2, a.3.
  // │ a.2 │     │
  // └─────┴─────┘
  function threePanes(): TabsState {
    let state = withTabs(["a"], "a");
    state = tabsReducer(state, { type: "split", orientation: "horizontal", pane: local("a.3") });
    state = tabsReducer(state, { type: "focusPane", paneId: "a.1" });
    return tabsReducer(state, { type: "split", orientation: "vertical", pane: local("a.2") });
  }
  const jump = (state: TabsState, index: number) => tabsReducer(state, { type: "focusPaneNumber", index });
  const focused = (state: TabsState) => activeTab(state)?.activePaneId;

  it("numbers panes in layout order, not in the order they were opened", () => {
    expect(paneIds(threePanes(), "a")).toEqual(["a.1", "a.2", "a.3"]);
    expect(focused(jump(threePanes(), 0))).toBe("a.1");
    expect(focused(jump(threePanes(), 1))).toBe("a.2");
    expect(focused(jump(threePanes(), 2))).toBe("a.3");
  });

  it("ignores a number with no pane, the pane already focused and an empty window", () => {
    const state = threePanes();
    expect(jump(state, 3)).toBe(state);
    expect(focused(state)).toBe("a.2");
    expect(jump(state, 1)).toBe(state);
    expect(jump(emptyTabs, 0)).toBe(emptyTabs);
  });

  it("remembers the pane it left, so closing the new one goes back", () => {
    let state = jump(threePanes(), 2);
    state = jump(state, 0);
    state = tabsReducer(state, { type: "closePane", paneId: "a.1" });
    expect(focused(state)).toBe("a.3");
  });

  it("restores a maximized layout to show the pane it goes to", () => {
    const state = tabsReducer(threePanes(), { type: "toggleMaximizePane" });
    expect(activeTab(jump(state, 2))).toMatchObject({ activePaneId: "a.3", paneMaximized: undefined });
  });
});

describe("tabsReducer: focus history", () => {
  const focused = (state: TabsState) => activeTab(state)?.activePaneId;

  it("closing the focused pane returns focus to the pane focused before it", () => {
    let state = withTabs(["a"], "a");
    state = tabsReducer(state, { type: "split", orientation: "horizontal", pane: local("a.2") });
    state = tabsReducer(state, { type: "split", orientation: "horizontal", pane: local("a.3") });
    state = tabsReducer(state, { type: "split", orientation: "horizontal", pane: local("a.4") });
    state = tabsReducer(state, { type: "focusPane", paneId: "a.1" });
    state = tabsReducer(state, { type: "focusPane", paneId: "a.3" });
    state = tabsReducer(state, { type: "closePane", paneId: "a.3" });
    expect(focused(state)).toBe("a.1");
    state = tabsReducer(state, { type: "closePane", paneId: "a.1" });
    expect(focused(state)).toBe("a.4");
    state = tabsReducer(state, { type: "closePane", paneId: "a.4" });
    expect(focused(state)).toBe("a.2");
  });

  it("skips panes that were closed in the meantime", () => {
    let state = withTabs(["a"], "a");
    state = tabsReducer(state, { type: "split", orientation: "horizontal", pane: local("a.2") });
    state = tabsReducer(state, { type: "split", orientation: "horizontal", pane: local("a.3") });
    state = tabsReducer(state, { type: "focusPane", paneId: "a.1" });
    state = tabsReducer(state, { type: "focusPane", paneId: "a.3" });
    state = tabsReducer(state, { type: "closePane", paneId: "a.1" });
    state = tabsReducer(state, { type: "closePane", paneId: "a.3" });
    expect(focused(state)).toBe("a.2");
  });

  it("closing a background pane keeps the focus and the way back", () => {
    let state = withTabs(["a"], "a");
    state = tabsReducer(state, { type: "split", orientation: "horizontal", pane: local("a.2") });
    state = tabsReducer(state, { type: "split", orientation: "horizontal", pane: local("a.3") });
    state = tabsReducer(state, { type: "focusPane", paneId: "a.1" });
    state = tabsReducer(state, { type: "closePane", paneId: "a.2" });
    expect(focused(state)).toBe("a.1");
    state = tabsReducer(state, { type: "closePane", paneId: "a.1" });
    expect(focused(state)).toBe("a.3");
  });

  it("closing the active tab returns to the tab active before it", () => {
    let state = withTabs(["a", "b", "c", "d"], "a");
    state = tabsReducer(state, { type: "activate", id: "c" });
    state = tabsReducer(state, { type: "activate", id: "b" });
    state = tabsReducer(state, { type: "close", id: "b" });
    expect(state.activeId).toBe("c");
    state = tabsReducer(state, { type: "close", id: "c" });
    expect(state.activeId).toBe("a");
  });

  it("closing a newly opened tab returns to the tab it was opened from", () => {
    let state = withTabs(["a", "b", "c"], "a");
    state = tabsReducer(state, { type: "open", tabId: "new", pane: local("new.1") });
    state = tabsReducer(state, { type: "closePane", paneId: "new.1" });
    expect(state.activeId).toBe("a");
  });

  it("skips tabs closed in the meantime and falls back to the neighbour when no earlier tab is left", () => {
    let state = withTabs(["a", "b", "c", "d"], "a");
    state = tabsReducer(state, { type: "activate", id: "d" });
    state = tabsReducer(state, { type: "activate", id: "b" });
    state = tabsReducer(state, { type: "close", id: "d" });
    state = tabsReducer(state, { type: "close", id: "a" });
    state = tabsReducer(state, { type: "close", id: "b" });
    expect(state.activeId).toBe("c");
  });

  it("keeps the state unchanged by actions that move no focus", () => {
    let state = withTabs(["a", "b"], "a");
    state = tabsReducer(state, { type: "activate", id: "b" });
    const retitled = tabsReducer(state, { type: "retitle", paneId: "a.1", title: "vim" });
    expect(retitled.tabHistory).toBe(state.tabHistory);
    expect(tabsReducer(retitled, { type: "activate", id: "b" }).tabHistory).toEqual(["a"]);
  });
});

describe("tabsReducer: pane state", () => {
  it("retitles a pane when its shell sets a title, and clears it on an empty title", () => {
    const titled = tabsReducer(withTabs(["a", "b"], "a"), { type: "retitle", paneId: "b.1", title: "vim notes.md" });
    expect(activePane(titled.tabs[1]!)).toEqual({ id: "b.1", kind: "local-terminal", title: "vim notes.md" });
    const cleared = tabsReducer(titled, { type: "retitle", paneId: "b.1", title: "  " });
    expect(activePane(cleared.tabs[1]!).title).toBeUndefined();
  });

  it("records a remote Terminal's Connection status as it changes", () => {
    const web = host("web");
    let state = tabsReducer(emptyTabs, { type: "open", tabId: "a", pane: remote("a.1", web) });
    expect(tabStatus(state.tabs[0]!)).toBe("connecting");
    state = tabsReducer(state, { type: "status", paneId: "a.1", status: "connected" });
    expect(tabStatus(state.tabs[0]!)).toBe("connected");
    state = tabsReducer(state, { type: "status", paneId: "a.1", status: "disconnected" });
    expect(tabStatus(state.tabs[0]!)).toBe("disconnected");
  });
});

describe("tabsReducer: a Terminal that ended", () => {
  const web = host("web");
  const workspace = (): TabsState => ({
    tabs: [tab("a", [remote("a.1", web, "connected"), local("a.2")]), tab("b", [local("b.1")])],
    activeId: "a",
  });
  const exited = (code: number | null) => ({ type: "exit", code }) as const;
  const lost = { type: "connectionLost" } as const;

  it("keeps every Terminal that ended when the setting is keep", () => {
    const state = workspace();
    expect(tabsReducer(state, { type: "terminalEnded", paneId: "a.1", end: exited(0), behavior: "keep" })).toBe(state);
    expect(tabsReducer(state, { type: "terminalEnded", paneId: "a.1", end: lost, behavior: "keep" })).toBe(state);
    expect(tabsReducer(state, { type: "terminalEnded", paneId: "b.1", end: exited(0), behavior: "keep" })).toBe(state);
  });

  it("always closes a Terminal whose shell exited or whose Connection was lost", () => {
    const state = workspace();
    expect(paneIds(tabsReducer(state, { type: "terminalEnded", paneId: "a.1", end: exited(1), behavior: "always" }), "a"))
      .toEqual(["a.2"]);
    expect(paneIds(tabsReducer(state, { type: "terminalEnded", paneId: "a.1", end: lost, behavior: "always" }), "a"))
      .toEqual(["a.2"]);
    expect(paneIds(tabsReducer(state, { type: "terminalEnded", paneId: "a.2", end: exited(null), behavior: "always" }), "a"))
      .toEqual(["a.1"]);
    expect(ids(tabsReducer(state, { type: "terminalEnded", paneId: "b.1", end: exited(0), behavior: "always" }))).toEqual(["a"]);
  });

  it("closes on a user exit only when the shell gave an exit code and its Connection was not lost", () => {
    const state = workspace();
    const behavior = "userExit";
    expect(paneIds(tabsReducer(state, { type: "terminalEnded", paneId: "a.1", end: exited(0), behavior }), "a")).toEqual(["a.2"]);
    expect(paneIds(tabsReducer(state, { type: "terminalEnded", paneId: "a.1", end: exited(130), behavior }), "a"))
      .toEqual(["a.2"]);
    expect(ids(tabsReducer(state, { type: "terminalEnded", paneId: "b.1", end: exited(0), behavior }))).toEqual(["a"]);

    expect(tabsReducer(state, { type: "terminalEnded", paneId: "a.1", end: lost, behavior })).toBe(state);
    expect(tabsReducer(state, { type: "terminalEnded", paneId: "a.1", end: exited(null), behavior })).toBe(state);
    expect(tabsReducer(state, { type: "terminalEnded", paneId: "b.1", end: exited(null), behavior })).toBe(state);
    const dropped = tabsReducer(state, { type: "status", paneId: "a.1", status: "disconnected" });
    expect(tabsReducer(dropped, { type: "terminalEnded", paneId: "a.1", end: exited(0), behavior })).toBe(dropped);
  });

  it("never closes a Terminal on its own in a locked tab", () => {
    const state = tabsReducer(tabsReducer(workspace(), { type: "setTabLocked", id: "a", locked: true }),
      { type: "setTabLocked", id: "b", locked: true });
    for (const behavior of ["always", "userExit"] as const) {
      expect(tabsReducer(state, { type: "terminalEnded", paneId: "a.1", end: exited(0), behavior })).toBe(state);
      expect(tabsReducer(state, { type: "terminalEnded", paneId: "b.1", end: exited(0), behavior })).toBe(state);
    }
    expect(tabsReducer(state, { type: "terminalEnded", paneId: "a.1", end: lost, behavior: "always" })).toBe(state);
  });

  it("ignores a pane that is no longer open", () => {
    const state = workspace();
    expect(tabsReducer(state, { type: "terminalEnded", paneId: "gone", end: exited(0), behavior: "always" })).toBe(state);
  });
});

describe("countTerminalsClosing", () => {
  const web = host("web");
  const idle = { shellIntegration: true, commandRunning: false, alternateScreen: false };
  const state = (): TabsState => ({
    tabs: [
      tab("a", [remote("a.1", web, "connected"), remote("a.2", web, "connected"), local("a.3")]),
      tab("b", [remote("b.1", web, "disconnected"), remote("b.2", web, "connecting")]),
    ],
    activeId: "a",
  });
  const count = (activity: Record<string, Partial<typeof idle> | undefined>, action: CloseAction = { type: "close", id: "a" }) =>
    countTerminalsClosing(state(), action, (paneId) => activity[paneId] && { ...idle, ...activity[paneId] });

  it("with Shell integration counts only Terminals running a command or a full-screen program", () => {
    expect(count({ "a.1": {}, "a.2": {} })).toBe(0);
    expect(count({ "a.1": { commandRunning: true }, "a.2": {} })).toBe(1);
    expect(count({ "a.1": { commandRunning: true }, "a.2": { alternateScreen: true } })).toBe(2);
  });

  it("without Shell integration still counts every connected remote Terminal", () => {
    expect(count({})).toBe(2);
    expect(count({ "a.1": { shellIntegration: false }, "a.2": {} })).toBe(1);
  });

  it("counts a Local terminal on the alternate screen, and no remote Terminal without a Connection", () => {
    expect(count({ "a.1": {}, "a.2": {}, "a.3": { shellIntegration: false, alternateScreen: true } })).toBe(1);
    expect(count({ "a.1": {}, "a.2": {}, "a.3": { shellIntegration: false } })).toBe(0);
    expect(count({ "b.1": { commandRunning: true }, "b.2": { alternateScreen: true } }, { type: "close", id: "b" })).toBe(0);
  });

  it("counts only the panes the close removes", () => {
    expect(count({}, { type: "closePane", paneId: "a.2" })).toBe(1);
    const locked = tabsReducer(state(), { type: "setTabLocked", id: "a", locked: true });
    expect(countTerminalsClosing(locked, { type: "close", id: "a" }, () => undefined)).toBe(0);
  });
});

describe("Durable Terminals", () => {
  const web = host("web");
  const durable = (id: string, status: Pane["status"], durableId: string): Pane =>
    ({ id, kind: "remote-terminal", host: web, status, durable: { id: durableId, from: 0 } });
  const state = (): TabsState => ({
    tabs: [
      tab("a", [durable("a.1", "connected", "0123456789abcdef"), remote("a.2", web, "connected")]),
      tab("b", [durable("b.1", "disconnected", "fedcba9876543210")]),
      tab("c", [local("c.1")]),
    ],
    activeId: "a",
  });

  it("lists the Durable Terminals a close would remove", () => {
    const closing = (action: CloseAction) => durableTerminalsClosing(state(), action).map((pane) => pane.id);
    expect(closing({ type: "close", id: "a" })).toEqual(["a.1"]);
    expect(closing({ type: "closeOthers", id: "c" })).toEqual(["a.1", "b.1"]);
    expect(closing({ type: "closePane", paneId: "a.2" })).toEqual([]);
    const locked = tabsReducer(state(), { type: "setTabLocked", id: "b", locked: true });
    expect(durableTerminalsClosing(locked, { type: "closeOthers", id: "c" }).map((pane) => pane.id)).toEqual(["a.1"]);
  });

  it("leaves Durable Terminals out of the running-command count: their close asks its own question", () => {
    const busy = { shellIntegration: true, commandRunning: true, alternateScreen: false };
    expect(countTerminalsClosing(state(), { type: "close", id: "a" }, () => busy)).toBe(1);
  });

  it("shows on the tab whether its Durable Terminal is attached, detached or ended", () => {
    const [a, b, c] = state().tabs;
    expect(tabDurableState(a!)).toBe("attached");
    expect(tabDurableState(b!)).toBe("detached");
    expect(tabDurableState(c!)).toBeUndefined();
    const ended = tabsReducer(state(), { type: "durableTerminal", paneId: "b.1", durable: undefined, ended: true });
    expect(tabDurableState(ended.tabs[1]!)).toBe("ended");
    // A new Durable Terminal in the same pane is attached again.
    const again = tabsReducer(ended, { type: "durableTerminal", paneId: "b.1", durable: { id: "0000000000000001", from: 4 } });
    expect(tabDurableState({ ...again.tabs[1]!, layout: { type: "pane", pane: { ...activePane(again.tabs[1]!), status: "connected" } } })).toBe("attached");
  });

  it("opening a Durable Terminal that a pane already shows focuses that pane", () => {
    const pane = newPane({ kind: "remote-terminal", host: web, durable: { id: "fedcba9876543210", from: 0 } });
    const next = tabsReducer(state(), { type: "open", tabId: "d", pane });
    expect(ids(next)).toEqual(["a", "b", "c"]);
    expect(next.activeId).toBe("b");
    const other = newPane({ kind: "remote-terminal", host: web, durable: { id: "1111111111111111", from: 0 } });
    expect(ids(tabsReducer(state(), { type: "open", tabId: "d", pane: other }))).toEqual(["a", "b", "c", "d"]);
  });
});

describe("newPane", () => {
  it("starts a remote Terminal as connecting, and a Local terminal with no Connection status", () => {
    const web = host("web");
    expect(newPane({ kind: "remote-terminal", host: web }, "p")).toEqual(remote("p", web, "connecting"));
    expect(newPane({ kind: "local-terminal" }, "q")).toEqual(local("q"));
  });
});

describe("tabStatus", () => {
  it("is the focused pane's status, and none for a Local terminal", () => {
    const web = host("web");
    const mixed: Tab = { ...tab("a", [remote("a.1", web, "connected"), local("a.2")]), activePaneId: "a.2" };
    expect(tabStatus(mixed)).toBeUndefined();
    expect(tabStatus({ ...mixed, activePaneId: "a.1" })).toBe("connected");
  });
});

describe("connectedHosts", () => {
  it("lists each Host with a connected Terminal once, in tab order", () => {
    const web = host("web", "web-1");
    const db = host("db", "db-1");
    const cache = host("cache", "cache-1");
    const state: TabsState = {
      tabs: [
        tab("a", [remote("a.1", web, "connected"), remote("a.2", web, "connected")]),
        tab("b", [remote("b.1", cache, "disconnected"), local("b.2")]),
        tab("c", [remote("c.1", db, "connected"), remote("c.2", web, "connecting")]),
      ],
      activeId: "a",
    };
    expect(connectedHosts(state).map((h) => h.name)).toEqual(["web-1", "db-1"]);
    expect(connectedHosts(emptyTabs)).toEqual([]);
  });
});

describe("reconnectingHosts", () => {
  it("lists each Host whose Terminal is retrying its Connection once, with how far the retries are", () => {
    const web = host("web", "web-1");
    const db = host("db", "db-1");
    let state: TabsState = {
      tabs: [
        tab("a", [remote("a.1", web, "connected"), remote("a.2", web, "connected")]),
        tab("b", [remote("b.1", db, "connected")]),
      ],
      activeId: "a",
    };
    expect(reconnectingHosts(state)).toEqual([]);

    state = tabsReducer(state, { type: "status", paneId: "a.1", status: "connecting", reconnecting: { attempt: 1, attempts: 3 } });
    state = tabsReducer(state, { type: "status", paneId: "a.2", status: "connecting", reconnecting: { attempt: 2, attempts: 3 } });
    expect(reconnectingHosts(state)).toEqual([{ host: web, attempt: 2, attempts: 3 }]);

    // Back up: no longer listed.
    state = tabsReducer(state, { type: "status", paneId: "a.1", status: "connected" });
    state = tabsReducer(state, { type: "status", paneId: "a.2", status: "connected" });
    expect(reconnectingHosts(state)).toEqual([]);
  });

  it("drops a Host once its retries give up", () => {
    const web = host("web", "web-1");
    let state: TabsState = { tabs: [tab("a", [remote("a.1", web, "connected")])], activeId: "a" };
    state = tabsReducer(state, { type: "status", paneId: "a.1", status: "connecting", reconnecting: { attempt: 3, attempts: 3 } });
    state = tabsReducer(state, { type: "status", paneId: "a.1", status: "disconnected" });
    expect(reconnectingHosts(state)).toEqual([]);
  });
});

describe("tabTitle", () => {
  const names = { "tabs.home": "Home", "tabs.localTerminal": "Local terminal", "tabs.settings": "Settings", "tabs.portForwards": "Port forwards", "tabs.sftp": "SFTP", "transfers.title": "Transfers" };
  const t = (key: keyof typeof names) => names[key];

  it("names the Home tab", () => {
    expect(tabTitle(tab("h", [{ id: "h.1", kind: "home" }]), t, 1)).toBe("Home");
  });

  it("names the Settings tab", () => {
    expect(tabTitle(tab("s", [{ id: "s.1", kind: "settings" }]), t, 1)).toBe("Settings");
  });

  it("numbers Local terminals after the first so tabs stay distinguishable", () => {
    expect(tabTitle(tab("a"), t, 1)).toBe("Local terminal");
    expect(tabTitle(tab("b"), t, 2)).toBe("Local terminal 2");
  });

  it("prefers the title the focused pane's shell set", () => {
    const titled = tab("a", [local("a.1"), { ...local("a.2"), title: "htop" }]);
    expect(tabTitle({ ...titled, activePaneId: "a.2" }, t, 2)).toBe("htop");
    expect(tabTitle(titled, t, 1)).toBe("Local terminal");
  });

  it("can show Host names without losing existing shell titles or overriding a custom name", () => {
    let state: TabsState = {
      tabs: [tab("a", [remote("a.1", host("web", "web-1")), { ...local("a.2"), title: "htop" }])],
      activeId: "a",
    };
    state = tabsReducer(state, { type: "retitle", paneId: "a.1", title: "Deploy shell" });
    expect(tabTitle(state.tabs[0]!, t, 1, "host")).toBe("web-1");
    expect(tabTitle(state.tabs[0]!, t, 1, "shell")).toBe("Deploy shell");

    state = tabsReducer(state, { type: "focusPane", paneId: "a.2" });
    expect(tabTitle(state.tabs[0]!, t, 2, "host")).toBe("Local terminal 2");
    state = tabsReducer(state, { type: "renameTab", id: "a", title: "Operations" });
    expect(tabTitle(state.tabs[0]!, t, 2, "host")).toBe("Operations");
  });

  it("keeps a custom title while pane focus and shell titles change, then restores the current automatic title", () => {
    let state: TabsState = { tabs: [tab("a", [local("a.1"), local("a.2")])], activeId: "a" };
    state = tabsReducer(state, { type: "renameTab", id: "a", title: "  Deploy  " });
    state = tabsReducer(state, { type: "focusPane", paneId: "a.2" });
    state = tabsReducer(state, { type: "retitle", paneId: "a.2", title: "vim notes.md" });
    expect(tabTitle(state.tabs[0]!, t, 1)).toBe("Deploy");

    state = tabsReducer(state, { type: "renameTab", id: "a", title: "  " });
    expect(tabTitle(state.tabs[0]!, t, 1)).toBe("vim notes.md");
  });

  it("names a Port forwards tab after its Host", () => {
    expect(tabTitle(tab("f", [{ id: "f.1", kind: "port-forwards", host: host("h", "web-1") }]), t, 1)).toBe(
      "Port forwards · web-1",
    );
  });

  it("reuses the standalone SFTP tab for a Host and keeps it separate from its Terminal", () => {
    const web = host("web", "web-1");
    const terminal = remote("r.1", web, "connected");
    const files = newPane({ kind: "sftp", host: web }, "f.1");
    let state = tabsReducer(emptyTabs, { type: "open", tabId: "terminal", pane: terminal });
    state = tabsReducer(state, { type: "open", tabId: "files", pane: files });
    state = tabsReducer(state, { type: "activate", id: "terminal" });
    state = tabsReducer(state, { type: "open", tabId: "duplicate", pane: newPane({ kind: "sftp", host: web }) });
    expect(state.tabs.map(({ id }) => id)).toEqual(["terminal", "files"]);
    expect(state.activeId).toBe("files");
    expect(tabTitle(state.tabs[1]!, t, 1)).toBe("SFTP · web-1");
  });

  it("names a remote Terminal after its Host", () => {
    expect(tabTitle(tab("r", [remote("r.1", host("h", "web-1"))]), t, 1)).toBe("web-1");
  });

  describe("with a title template", () => {
    const live = { cwd: "/srv/app", command: "npm test", progress: "40%" };
    const titled = (pane: Pane) => tab("r", [{ ...pane, title: "deploy@10.0.0.5: ~" }]);

    it("fills a remote Terminal's template from its Host, directory, command, program title and progress", () => {
      const terminal = titled(remote("r.1", host("h", "web-1")));
      expect(tabTitle(terminal, t, 1, "template", false, { template: "{host} {dir} — {command} {progress}", live }))
        .toBe("web-1 app — npm test 40%");
      expect(tabTitle(terminal, t, 1, "template", false, { template: "{title}", live })).toBe("deploy@10.0.0.5: ~");
      expect(tabTitle(terminal, t, 1, "template", false, { template: "{dir} — {command}", live: { cwd: "/srv/app" } }))
        .toBe("app");
    });

    it("gives a Local terminal its label as the Host and its own directory", () => {
      const terminal = tab("l", [{ id: "l.1", kind: "local-terminal", cwd: "/Users/me/src" }]);
      expect(tabTitle(terminal, t, 2, "template", false, { template: "{host}: {dir}" })).toBe("Local terminal 2: src");
    });

    it("falls back to the automatic title when the template leaves nothing", () => {
      expect(tabTitle(tab("r", [remote("r.1", host("h", "web-1"))]), t, 1, "template", false, { template: "{command}" }))
        .toBe("web-1");
    });

    it("yields to a custom title", () => {
      const renamed = { ...titled(remote("r.1", host("h", "web-1"))), customTitle: "Deploy" };
      expect(tabTitle(renamed, t, 1, "template", false, { template: "{host} {command}", live })).toBe("Deploy");
    });

    it("only applies to Terminals", () => {
      expect(tabTitle(tab("s", [{ id: "s.1", kind: "settings" }]), t, 1, "template", false, { template: "{host}", live }))
        .toBe("Settings");
    });

    it("in privacy mode leaves out the program title and the command line, and shows a Temporary Host as its address's stand-in without the user", () => {
      const temporary = { ...host("tmp", "deploy@10.0.0.5"), temporary: true as const };
      const terminal = titled(remote("r.1", temporary));
      const fake = /^(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+/;
      const title = tabTitle(terminal, t, 1, "template", true, { template: "{host} {title} {command} {dir} {progress}", live });
      expect(title).toMatch(new RegExp(`${fake.source} app 40%$`));
      expect(tabTitle({ ...terminal, customTitle: "deploy@10.0.0.5" }, t, 1, "template", true, { template: "{title}", live }))
        .toBe(title.replace(" app 40%", ""));
    });

    it("in privacy mode shows stand-ins for addresses in Host names, also on SFTP and Port forwards tabs", () => {
      const named = { ...host("h", "db.internal"), address: "db.internal" };
      const titles = (privacyMode: boolean) => [
        tabTitle(tab("r", [remote("r.1", named)]), t, 1, "host", privacyMode),
        tabTitle(tab("s", [{ id: "s.1", kind: "sftp", host: named }]), t, 1, "host", privacyMode),
        tabTitle(tab("p", [{ id: "p.1", kind: "port-forwards", host: named }]), t, 1, "host", privacyMode),
      ];
      expect(titles(false)).toEqual(["db.internal", "SFTP · db.internal", "Port forwards · db.internal"]);
      const [name, ...others] = titles(true);
      expect(name).toMatch(/^host-[0-9a-f]{6}\.example\.com$/);
      expect(others).toEqual([`SFTP · ${name}`, `Port forwards · ${name}`]);
    });
  });
});

describe("emptyTabs", () => {
  it("has no tabs and nothing active", () => {
    expect(emptyTabs).toEqual({ tabs: [], activeId: null });
  });
});

describe("startupTabs", () => {
  it("opens with the Home tab and no Terminal", () => {
    const state = startupTabs();
    expect(state.tabs).toHaveLength(1);
    expect(activePane(state.tabs[0]!).kind).toBe("home");
    expect(state.activeId).toBe(state.tabs[0]!.id);
  });
});

describe("a tab moved in from another Window", () => {
  const moved = { id: "moved", activePaneId: "m", layout: { type: "pane", pane: newPane({ kind: "local-terminal" }, "m") }, locked: true } as const;

  it("joins at the end of the strip as the active tab, keeping its lock", () => {
    const start = tabsReducer(emptyTabs, { type: "open", tabId: "home", pane: newPane({ kind: "home" }, "h") });
    const next = tabsReducer(start, { type: "adoptMovedTab", tab: moved });
    expect(next.tabs.map((tab) => tab.id)).toEqual(["home", "moved"]);
    expect(next.activeId).toBe("moved");
    expect(next.tabs[1]!.locked).toBe(true);
  });

  it("leaves again, lock and all, when the move fails", () => {
    const start = tabsReducer(emptyTabs, { type: "open", tabId: "home", pane: newPane({ kind: "home" }, "h") });
    const adopted = tabsReducer(start, { type: "adoptMovedTab", tab: moved });
    const back = tabsReducer(adopted, { type: "removeMovedTab", id: "moved" });
    expect(back.tabs.map((tab) => tab.id)).toEqual(["home"]);
    expect(back.activeId).toBe("home");
  });
});
