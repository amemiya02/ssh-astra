import { describe, expect, it } from "vitest";
import type { Host } from "@/lib/ipc/hosts";
import { closedTabPaneIds, maxClosedTabs, workspaceReducer, type WorkspaceAction, type WorkspaceState } from "./closed-tabs";
import { activeTab, newPane, nextRestoreConnection, tabPanes, type Pane, type PaneKind } from "./tabs";
import type { RestoreTabs } from "./workspace-prefs";

const host = (id: string): Host => ({
  id,
  name: id,
  address: "10.0.0.5",
  port: 22,
  user: "deploy",
  auth: { type: "password" },
  jumpHost: null,
  groupId: null,
  forwards: [],
});
const web = host("web");
const temporary = { ...host("quick"), temporary: true } as Host;

function run(state: WorkspaceState, ...actions: WorkspaceAction[]): WorkspaceState {
  return actions.reduce(workspaceReducer, state);
}

const open = (tabId: string, kind: PaneKind, paneId = `${tabId}.1`): WorkspaceAction =>
  ({ type: "open", tabId, pane: newPane(kind, paneId) });
const reopen = (mode: RestoreTabs = "layout", hosts: Host[] = [web]): WorkspaceAction =>
  ({ type: "reopenClosedTab", hosts, mode });
const empty: WorkspaceState = { tabs: [], activeId: null };
const local: PaneKind = { kind: "local-terminal", cwd: "/srv/app" };
const tabIds = (state: WorkspaceState) => state.tabs.map((tab) => tab.id);

describe("reopening closed tabs", () => {
  it("brings back the last closed tab first, where it was, with its layout and title", () => {
    let state = run(empty, open("a", local), open("b", local), open("c", local));
    state = run(state,
      { type: "split", orientation: "vertical", pane: newPane({ kind: "local-terminal" }, "b.2"), paneId: "b.1" },
      { type: "renameTab", id: "b", title: "Build" },
      { type: "close", id: "b" },
      { type: "close", id: "c" },
    );
    expect(tabIds(state)).toEqual(["a"]);

    state = run(state, reopen());
    expect(tabIds(state)).toEqual(["a", "c"]);
    expect(state.activeId).toBe("c");

    state = run(state, reopen());
    expect(tabIds(state)).toEqual(["a", "b", "c"]);
    const reopened = activeTab(state)!;
    expect(reopened).toMatchObject({ id: "b", customTitle: "Build", activePaneId: "b.2" });
    expect(reopened.layout).toMatchObject({ type: "split", orientation: "vertical" });
    expect(tabPanes(reopened).map((pane) => pane.id)).toEqual(["b.1", "b.2"]);
    // A Local terminal starts a new shell in its saved directory.
    expect(tabPanes(reopened)[0]).toEqual({ id: "b.1", kind: "local-terminal", cwd: "/srv/app" });

    expect(run(state, reopen())).toBe(state);
  });

  it("keeps the last ten closed tabs", () => {
    let state = empty;
    for (let i = 0; i < maxClosedTabs + 2; i++) state = run(state, open(`t${i}`, local), { type: "close", id: `t${i}` });
    expect(state.closedTabs).toHaveLength(maxClosedTabs);
    for (let i = 0; i < maxClosedTabs; i++) state = run(state, reopen());
    expect(tabIds(state).sort()).toEqual(Array.from({ length: maxClosedTabs }, (_, i) => `t${i + 2}`).sort());
    expect(run(state, reopen())).toBe(state);
  });

  it("records every tab a close removes, the last in tab order reopening first", () => {
    let state = run(empty, open("a", local), open("b", local), open("c", local), { type: "closeOthers", id: "a" });
    expect(closedTabPaneIds(state.closedTabs)).toEqual(["c.1", "b.1"]);
    state = run(state, reopen());
    expect(state.activeId).toBe("c");
  });

  it("records a tab whose last pane closed, but not a pane closed out of a split tab", () => {
    let state = run(empty, open("a", local),
      { type: "split", orientation: "horizontal", pane: newPane(local, "a.2"), paneId: "a.1" },
      { type: "closePane", paneId: "a.2" });
    expect(state.closedTabs ?? []).toEqual([]);
    state = run(state, { type: "closePane", paneId: "a.1" });
    expect(closedTabPaneIds(state.closedTabs)).toEqual(["a.1"]);
  });

  it("does not record tabs that moved to another Window or into another tab's pane", () => {
    const state = run(empty, open("a", local), open("b", local),
      { type: "moveTabToPane", tabId: "b", targetPaneId: "a.1", side: "right" },
      open("c", local),
      { type: "removeMovedTab", id: "c" });
    expect(state.closedTabs ?? []).toEqual([]);
  });

  it("never reopens a Temporary Host's Terminal, and leaves it out of a split tab", () => {
    let state = run(empty, open("quick", { kind: "remote-terminal", host: temporary }), { type: "close", id: "quick" });
    expect(state.closedTabs ?? []).toEqual([]);

    state = run(state, open("mixed", local),
      { type: "split", orientation: "horizontal", pane: newPane({ kind: "remote-terminal", host: temporary }, "mixed.2"), paneId: "mixed.1" },
      { type: "close", id: "mixed" },
      reopen());
    expect(tabPanes(activeTab(state)!).map((pane) => pane.id)).toEqual(["mixed.1"]);
  });

  it("keeps nothing in privacy mode and forgets what it had when privacy mode turns on", () => {
    let state = run(empty, open("a", local), { type: "close", id: "a" });
    expect(closedTabPaneIds(state.closedTabs)).toEqual(["a.1"]);

    state = run(state, { type: "keepClosedTabs", keep: false });
    expect(closedTabPaneIds(state.closedTabs)).toEqual([]);
    state = run(state, open("b", local), { type: "close", id: "b" });
    expect(closedTabPaneIds(state.closedTabs)).toEqual([]);
    expect(run(state, reopen())).toBe(state);

    state = run(state, { type: "keepClosedTabs", keep: true }, open("c", local), { type: "close", id: "c" });
    expect(closedTabPaneIds(state.closedTabs)).toEqual(["c.1"]);
  });

  it("reconnects a remote Terminal the way restored tabs do, with the Host as it is now", () => {
    const renamed = { ...web, name: "web (renamed)" };
    let state = run(empty, open("r", { kind: "remote-terminal", host: web }), { type: "close", id: "r" });
    const manual = run(state, reopen("layout", [renamed]));
    expect(tabPanes(manual.tabs[0]!)[0]).toEqual({
      id: "r.1", kind: "remote-terminal", host: renamed, status: "disconnected", restoreConnection: "manual",
    });
    expect(tabPanes(run(state, reopen("none", [renamed])).tabs[0]!)[0]).toMatchObject({ restoreConnection: "manual" });

    // In the startup queue after the Terminals already waiting there.
    const waiting = { ...newPane({ kind: "remote-terminal", host: web }, "queued.1"), restoreConnection: { order: 3 } };
    state = run(state, { type: "open", tabId: "queued", pane: waiting });
    const queued = run(state, reopen("connect"));
    expect(tabPanes(queued.tabs.find((tab) => tab.id === "r")!)[0]).toMatchObject({ restoreConnection: { order: 4 } });
  });

  it("connects a reopened tab's panes as it is shown when restored tabs connect on switch", () => {
    let state = run(empty,
      open("r", { kind: "remote-terminal", host: web }),
      { type: "split", orientation: "horizontal", pane: newPane({ kind: "remote-terminal", host: web }, "r.2"), paneId: "r.1" },
      open("other", local),
      { type: "close", id: "r" },
    );
    state = run(state, reopen("connectOnSwitch"));
    expect(activeTab(state)?.id).toBe("r");
    expect(tabPanes(activeTab(state)!).map((pane) => pane.restoreConnection)).toEqual([{ order: 0 }, { order: 1 }]);
    expect(nextRestoreConnection(state.tabs)).toBe("r.1");
  });

  it("drops a pane whose Host was deleted, and the whole tab when nothing is left", () => {
    const state = run(empty, open("r", { kind: "remote-terminal", host: web }), { type: "close", id: "r" });
    const next = run(state, reopen("layout", []));
    expect(next.tabs).toEqual([]);
    expect(next.closedTabs ?? []).toEqual([]);
  });

  it("attaches a Durable Terminal closed with Keep running again, but not one closed with End", () => {
    const durable = { id: "0123456789abcdef", from: 42 };
    const base = run(empty, open("d", { kind: "remote-terminal", host: web, durable }));
    const kept = run(base, { type: "close", id: "d" }, reopen());
    expect(tabPanes(kept.tabs[0]!)[0]).toMatchObject({ durable });

    const ended = run(base, { type: "close", id: "d", endDurable: true }, reopen());
    expect(tabPanes(ended.tabs[0]!)[0]).not.toHaveProperty("durable");
  });

  it("does not open a second copy of a one-of-a-kind pane or an attached Durable Terminal", () => {
    const durable = { id: "0123456789abcdef", from: 0 };
    let state = run(empty, open("s", { kind: "settings" }), { type: "close", id: "s" }, open("s2", { kind: "settings" }));
    state = run(state, reopen());
    expect(tabIds(state)).toEqual(["s2"]);
    expect(state.closedTabs ?? []).toEqual([]);

    state = run(state, open("d", { kind: "remote-terminal", host: web, durable }), { type: "close", id: "d" },
      open("again", { kind: "remote-terminal", host: web, durable }), reopen());
    expect(tabIds(state)).toEqual(["s2", "again"]);
  });

  it("keeps no live state or Host details in the closed tab", () => {
    const pane: Pane = { ...newPane({ kind: "remote-terminal", host: web }, "r.1"), status: "connected", terminalId: 7, title: "root@web" };
    const state = run(empty, { type: "open", tabId: "r", pane }, { type: "close", id: "r" });
    const saved = JSON.stringify(state.closedTabs);
    expect(saved).not.toContain("10.0.0.5");
    expect(saved).not.toContain("root@web");
    expect(saved).not.toContain("terminalId");
  });
});
