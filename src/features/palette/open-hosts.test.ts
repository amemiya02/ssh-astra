import { describe, expect, it } from "vitest";
import { emptyTabs, newPane, nextRestoreConnection, tabPanes, tabsReducer, type PaneKind, type TabsState } from "@/features/workspace/tabs";
import type { Host } from "@/lib/ipc/hosts";
import { openHostPanes } from "./open-hosts";

const host = (id: string) => ({ id, name: id, address: `${id}.test`, user: "me", port: 22 }) as Host;
const [a, b] = [host("a"), host("b")] as const;
const terminal = (h: Host): PaneKind => ({ kind: "remote-terminal", host: h });

function open(...kinds: PaneKind[]): TabsState {
  return kinds.reduce((state, kind, i) => tabsReducer(state, { type: "open", tabId: `t${i}`, pane: newPane(kind, `p${i}`) }), emptyTabs);
}

describe("openHostPanes", () => {
  it("names the pane of each Host with a Terminal open, and nothing for other panes", () => {
    const state = open(terminal(a), { kind: "sftp", host: b }, { kind: "local-terminal" });
    expect([...openHostPanes(state)]).toEqual([["a", "p0"]]);
  });

  it("prefers the active tab, then the tabs active most recently, then strip order", () => {
    let state = open(terminal(a), terminal(a), terminal(a), { kind: "home" });
    expect(openHostPanes({ ...state, tabHistory: undefined }).get("a")).toBe("p0");
    expect(openHostPanes(state).get("a")).toBe("p2");
    state = tabsReducer(state, { type: "activate", id: "t1" });
    state = tabsReducer(state, { type: "activate", id: "t3" });
    expect(openHostPanes(state).get("a")).toBe("p1");
    state = tabsReducer(state, { type: "activate", id: "t2" });
    expect(openHostPanes(state).get("a")).toBe("p2");
  });

  it("prefers the focused pane of a split tab, then the panes focused most recently", () => {
    let state = open(terminal(a));
    state = tabsReducer(state, { type: "split", orientation: "horizontal", pane: newPane(terminal(a), "p1") });
    state = tabsReducer(state, { type: "split", orientation: "horizontal", pane: newPane(terminal(b), "p2") });
    expect(openHostPanes(state).get("a")).toBe("p1");
    state = tabsReducer(state, { type: "focusPane", paneId: "p0" });
    expect(openHostPanes(state).get("a")).toBe("p0");
    state = tabsReducer(state, { type: "focusPane", paneId: "p2" });
    expect(openHostPanes(state).get("a")).toBe("p0");
  });

  it("names a Terminal waiting to be shown, which switching to it connects", () => {
    const waiting = { ...newPane(terminal(b), "waiting"), restoreConnection: "whenShown" as const };
    const shown = open(terminal(a));
    let state: TabsState = { ...shown, tabs: [...shown.tabs, { id: "later", layout: { type: "pane", pane: waiting }, activePaneId: "waiting" }] };
    expect(tabPanes(state.tabs[1]!)[0]?.restoreConnection).toBe("whenShown");
    const paneId = openHostPanes(state).get("b")!;
    state = tabsReducer(state, { type: "focusPane", paneId });
    expect(state.activeId).toBe("later");
    expect(nextRestoreConnection(state.tabs)).toBe("waiting");
  });

  it("counts a Terminal that has not connected yet as open", () => {
    const state = tabsReducer(open(terminal(a)), { type: "status", paneId: "p0", status: "disconnected" });
    expect(openHostPanes(state).get("a")).toBe("p0");
  });
});
