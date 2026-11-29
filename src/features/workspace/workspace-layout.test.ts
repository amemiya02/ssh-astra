import { describe, expect, it, vi } from "vitest";
import { openSettings } from "@/lib/storage";
import type { Host } from "@/lib/ipc/hosts";
import { connectedHosts, emptyTabs, newPane, nextRestoreConnection, tabPanes, tabsReducer } from "./tabs";
import { restoreBroadcastGroups, restoreWorkspaceLayout, serializeWorkspaceLayout, workspaceLayoutSetting } from "./workspace-layout";
import { workspaceSetting } from "./workspace-prefs";

const local = (id: string) => newPane({ kind: "local-terminal" }, id);
const pane = (id: string) => ({ type: "pane", pane: local(id) });

describe("workspace layout storage", () => {
  it("repairs a flat layout into a split tree with the same pane order, proportions and focus", () => {
    const raw = {
      activeId: "work",
      tabs: [{
        id: "work",
        orientation: "vertical",
        panes: [local("a"), local("b"), local("c")],
        ratios: [20, 30, 50],
        activePaneId: "b",
      }],
    };
    expect(workspaceLayoutSetting.parse(raw)).toEqual({
      activeId: "work",
      tabs: [{
        id: "work",
        activePaneId: "b",
        layout: {
          type: "split",
          orientation: "vertical",
          children: [
            { ratio: 0.2, layout: pane("a") },
            { ratio: 0.3, layout: pane("b") },
            { ratio: 0.5, layout: pane("c") },
          ],
        },
      }],
    });
  });

  it("gives equal shares to panes from the original flat format without saved proportions", () => {
    const tabs = [{ id: "work", orientation: "horizontal", activePaneId: "a", panes: [local("a"), local("b")] }];
    expect(workspaceLayoutSetting.parse({ tabs, activeId: "work" }).tabs[0]?.layout).toEqual({
      type: "split",
      orientation: "horizontal",
      children: [{ ratio: 0.5, layout: pane("a") }, { ratio: 0.5, layout: pane("b") }],
    });
  });

  it("drops invalid panes, collapses damaged branches, and repairs invalid proportions and focus", () => {
    const raw = {
      activeId: "gone",
      tabs: [null, {
        id: "work",
        activePaneId: "gone",
        layout: {
          type: "split",
          orientation: "invalid",
          children: [
            { ratio: -2, layout: pane("a") },
            { ratio: Infinity, layout: { type: "split", children: [null, { ratio: 10, layout: pane("b") }] } },
            { ratio: 0.2, layout: { type: "pane", pane: { id: "gone", kind: "remote-terminal" } } },
            { ratio: 0.8, layout: pane("a") },
          ],
        },
      }],
    };
    expect(workspaceLayoutSetting.parse(raw)).toEqual({
      activeId: "work",
      tabs: [{
        id: "work",
        activePaneId: "a",
        layout: {
          type: "split",
          orientation: "horizontal",
          children: [{ ratio: 0.5, layout: pane("a") }, { ratio: 0.5, layout: pane("b") }],
        },
      }],
    });
  });

  it("saves and loads the new proportion of a nested split", async () => {
    let state = tabsReducer(emptyTabs, { type: "open", tabId: "work", pane: local("a") });
    state = tabsReducer(state, { type: "split", orientation: "horizontal", pane: local("b") });
    state = tabsReducer(state, { type: "split", orientation: "vertical", pane: local("c") });
    state = tabsReducer(state, { type: "resizeSplit", tabId: "work", path: [1], after: 0, fraction: 0.75 });

    let saved: Record<string, unknown> = {};
    const backend = {
      load: () => Promise.resolve(saved),
      save: vi.fn((section: string, value: unknown) => {
        saved = JSON.parse(JSON.stringify({ [section]: value })) as Record<string, unknown>;
        return Promise.resolve();
      }),
    };
    const settings = await openSettings(backend);
    settings.set(workspaceLayoutSetting, serializeWorkspaceLayout(state));
    const reopened = await openSettings(backend);
    expect(reopened.get(workspaceLayoutSetting).tabs[0]?.layout).toEqual({
      type: "split",
      orientation: "horizontal",
      children: [
        { ratio: 0.5, layout: pane("a") },
        { ratio: 0.5, layout: {
          type: "split",
          orientation: "vertical",
          children: [{ ratio: 0.75, layout: pane("b") }, { ratio: 0.25, layout: pane("c") }],
        } },
      ],
    });
  });

  it("preserves the saved split layout when a pane is maximized", () => {
    const opened = tabsReducer(emptyTabs, { type: "open", tabId: "work", pane: local("a") });
    const split = tabsReducer(opened, { type: "split", orientation: "horizontal", pane: local("b") });
    const maximized = tabsReducer(split, { type: "toggleMaximizePane" });
    expect(serializeWorkspaceLayout(maximized)).toStrictEqual(serializeWorkspaceLayout(split));
  });

  it("records a remote pane's Host id without the Host or its live Terminal state", () => {
    const host: Host = {
      id: "remote",
      name: "Remote",
      address: "remote.example",
      port: 22,
      user: "operator",
      auth: { type: "password" },
      jumpHost: null,
      groupId: null,
      forwards: [],
    };
    const remote = newPane({ kind: "remote-terminal", host }, "a");
    const state = tabsReducer(emptyTabs, {
      type: "open",
      tabId: "work",
      pane: { ...remote, status: "connected", title: "Editor" },
    });
    expect(serializeWorkspaceLayout(state).tabs[0]?.layout).toEqual({
      type: "pane",
      pane: { id: "a", kind: "remote-terminal", hostId: "remote" },
    });
  });
});

const host: Host = {
  id: "kept",
  name: "Current name",
  address: "current.example",
  port: 22,
  user: "operator",
  auth: { type: "password" },
  jumpHost: null,
  groupId: null,
  forwards: [],
};

const remote = (id: string, hostId: string) => ({ type: "pane", pane: { id, kind: "remote-terminal", hostId } });

describe("workspace startup", () => {
  it("restores the saved tree and customization, rehydrates current Hosts, and removes panes for deleted Hosts", () => {
    const raw = {
      activeId: "removed",
      tabs: [
        { id: "removed", layout: remote("missing", "deleted"), locked: true },
        {
          id: "work",
          activePaneId: "gone",
          customTitle: "  Ops  ",
          color: "green",
          locked: true,
          notify: { finish: true, output: "yes", extra: true },
          layout: {
            type: "split",
            orientation: "vertical",
            children: [
              { ratio: 0.1875, layout: {
                type: "split",
                orientation: "horizontal",
                children: [
                  { ratio: 0.5, layout: remote("live", "kept") },
                  { ratio: 0.5, layout: remote("gone-inner", "deleted") },
                ],
              } },
              { ratio: 0.5, layout: remote("gone", "deleted") },
              { ratio: 0.3125, layout: pane("local") },
            ],
          },
        },
      ],
    };
    const saved = workspaceLayoutSetting.parse(raw);
    const state = restoreWorkspaceLayout(saved, [host], "layout");

    expect(nextRestoreConnection(state.tabs)).toBeUndefined();
    expect(state.activeId).toBe("work");
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0]).toMatchObject({
      id: "work", activePaneId: "live", customTitle: "Ops", color: "green", locked: true, notify: { finish: true },
    });
    expect(tabPanes(state.tabs[0]!)).toEqual([
      { id: "live", kind: "remote-terminal", host, status: "disconnected", restoreConnection: "manual" },
      local("local"),
    ]);
    expect(serializeWorkspaceLayout(state)).toEqual({
      activeId: "work",
      tabs: [{
        id: "work",
        activePaneId: "live",
        customTitle: "Ops",
        color: "green",
        locked: true,
        notify: { finish: true },
        layout: {
          type: "split",
          orientation: "vertical",
          children: [
            { ratio: 0.375, layout: remote("live", "kept") },
            { ratio: 0.625, layout: pane("local") },
          ],
        },
      }],
    });
  });

  it("advances automatic reconnections after success, failure, or closure without changing focus", () => {
    const saved = workspaceLayoutSetting.parse({
      activeId: "home",
      tabs: [
        { id: "first-tab", layout: remote("first", "kept") },
        { id: "second-tab", layout: remote("second", "kept") },
        { id: "third-tab", layout: remote("third", "kept") },
        { id: "home", layout: { type: "pane", pane: { id: "home-pane", kind: "home" } } },
      ],
    });
    let state = restoreWorkspaceLayout(saved, [host], "connect");
    expect(nextRestoreConnection(state.tabs)).toBe("first");
    state = tabsReducer(state, { type: "move", id: "third-tab", to: 0 });
    state = tabsReducer(state, { type: "status", paneId: "first", status: "connecting" });
    expect(nextRestoreConnection(state.tabs)).toBe("first");
    state = tabsReducer(state, { type: "status", paneId: "first", status: "connected" });
    expect(nextRestoreConnection(state.tabs)).toBe("second");
    state = tabsReducer(state, { type: "status", paneId: "second", status: "disconnected" });
    expect(nextRestoreConnection(state.tabs)).toBe("third");
    state = tabsReducer(state, { type: "close", id: "third-tab" });
    expect(nextRestoreConnection(state.tabs)).toBeUndefined();
    expect(state.activeId).toBe("home");
  });

  it("connects a restored tab only once it is switched to, all of its split panes together", () => {
    const durable = { id: "0123456789abcdef", from: 4096 };
    const split = (left: unknown, right: unknown) => ({
      type: "split", orientation: "horizontal", children: [{ ratio: 0.5, layout: left }, { ratio: 0.5, layout: right }],
    });
    const saved = workspaceLayoutSetting.parse({
      activeId: "shown",
      tabs: [
        { id: "away", layout: split(remote("away-a", "kept"), remote("away-b", "kept")) },
        { id: "shown", layout: split(remote("shown-a", "kept"), remote("shown-b", "kept")) },
        { id: "durable", layout: { type: "pane", pane: { id: "kept-running", kind: "remote-terminal", hostId: "kept", durable } } },
      ],
    });
    let state = restoreWorkspaceLayout(saved, [host], "connectOnSwitch");

    // The tab shown at startup joins the startup queue; the others wait to be switched to.
    expect(nextRestoreConnection(state.tabs)).toBe("shown-a");
    const waiting = (id: string) => state.tabs.flatMap(tabPanes).find((pane) => pane.id === id)?.restoreConnection;
    expect(waiting("away-a")).toBe("whenShown");
    expect(waiting("away-b")).toBe("whenShown");
    expect(waiting("kept-running")).toBe("whenShown");
    expect(connectedHosts(state)).toEqual([]);

    state = tabsReducer(state, { type: "status", paneId: "shown-a", status: "connected" });
    expect(nextRestoreConnection(state.tabs)).toBe("shown-b");
    state = tabsReducer(state, { type: "status", paneId: "shown-b", status: "connected" });
    expect(nextRestoreConnection(state.tabs)).toBeUndefined();
    expect(waiting("away-a")).toBe("whenShown");

    // Never visited, its Durable Terminal (still running on the Host) is saved as it was.
    expect(serializeWorkspaceLayout(state).tabs[2]?.layout).toEqual(
      { type: "pane", pane: { id: "kept-running", kind: "remote-terminal", hostId: "kept", durable } });

    state = tabsReducer(state, { type: "activate", id: "away" });
    expect(nextRestoreConnection(state.tabs)).toBe("away-a");
    state = tabsReducer(state, { type: "status", paneId: "away-a", status: "disconnected" });
    expect(nextRestoreConnection(state.tabs)).toBe("away-b");
    expect(waiting("kept-running")).toBe("whenShown");

    state = tabsReducer(state, { type: "activate", id: "durable" });
    expect(waiting("away-b")).toEqual({ order: expect.any(Number) });
    expect(tabPanes(state.tabs[2]!)[0]).toMatchObject({ durable, restoreConnection: { order: expect.any(Number) } });
  });

  it("gives a restored Terminal back the tmux session its tmux view showed, and drops one that is not tmux's", () => {
    const tmuxSession = { socket: "/tmp/tmux-1000/default", server: 42, session: 3, created: 1_700_000_000 };
    const pane = (session: unknown, id = "t") => ({ type: "pane", pane: { id, kind: "remote-terminal", hostId: "kept", tmuxSession: session } });
    const saved = workspaceLayoutSetting.parse({
      activeId: "tmux",
      tabs: [
        { id: "tmux", layout: pane(tmuxSession) },
        { id: "relative", layout: pane({ ...tmuxSession, socket: "tmux-1000/default" }, "r") },
        { id: "negative", layout: pane({ ...tmuxSession, session: -1 }, "n") },
      ],
    });

    expect(saved.tabs.map((tab) => tab.layout.type === "pane" && "tmuxSession" in tab.layout.pane)).toEqual([true, false, false]);
    const state = restoreWorkspaceLayout(saved, [host], "connect");
    expect(tabPanes(state.tabs[0]!)[0]).toMatchObject({ tmuxSession });
  });

  it("starts on Home with restoration disabled and when no saved pane survives", () => {
    const saved = workspaceLayoutSetting.parse({
      activeId: "work",
      tabs: [{ id: "work", activePaneId: "remote", layout: remote("remote", "kept") }],
    });
    for (const state of [restoreWorkspaceLayout(saved, [host], "none"), restoreWorkspaceLayout(saved, [], "layout")]) {
      expect(state.activeId).toBe(state.tabs[0]?.id);
      expect(state.tabs).toHaveLength(1);
      expect(tabPanes(state.tabs[0]!).map(({ kind }) => kind)).toEqual(["home"]);
    }
  });

  it("defaults to layout-only restoration and confirmation and repairs unknown options", () => {
    expect(workspaceSetting.parse(undefined)).toMatchObject({ restoreTabs: "layout", confirmClose: true });
    expect(workspaceSetting.parse({ restoreTabs: "unknown", confirmClose: "false" })).toMatchObject({
      restoreTabs: "layout", confirmClose: true,
    });
    expect(workspaceSetting.parse({ restoreTabs: "connect" })).toMatchObject({ restoreTabs: "connect", confirmClose: true });
    expect(workspaceSetting.parse({ restoreTabs: "connectOnSwitch" })).toMatchObject({ restoreTabs: "connectOnSwitch" });
    expect(workspaceSetting.parse({ restoreTabs: "none", confirmClose: false })).toMatchObject({
      restoreTabs: "none", confirmClose: false,
    });
  });

  it("repairs tab strip preferences in settings from older or hand-edited files", () => {
    expect(workspaceSetting.parse({ restoreTabs: "connect" })).toMatchObject({
      tabOrientation: "horizontal",
      verticalTabWidth: 192,
      verticalTabsCompact: false,
      groupTabsByHost: false,
    });
    expect(workspaceSetting.parse({
      tabOrientation: "vertical", verticalTabWidth: 400, verticalTabsCompact: true, groupTabsByHost: true,
    })).toMatchObject({
      tabOrientation: "vertical",
      verticalTabWidth: 320,
      verticalTabsCompact: true,
      groupTabsByHost: true,
    });
  });
});

describe("a remote pane's Durable Terminal", () => {
  const durable = { id: "0123456789abcdef", from: 4096 };

  it("is saved with the pane, kept through a restart, and forgotten once its shell ends", () => {
    let state = tabsReducer(emptyTabs, { type: "open", tabId: "work", pane: newPane({ kind: "remote-terminal", host }, "a") });
    const before = state;
    state = tabsReducer(state, { type: "durableTerminal", paneId: "a", durable });
    expect(tabsReducer(state, { type: "durableTerminal", paneId: "a", durable: { ...durable } })).toBe(state);
    expect(tabsReducer(before, { type: "durableTerminal", paneId: "a", durable: undefined })).toBe(before);

    const saved = workspaceLayoutSetting.parse(JSON.parse(JSON.stringify(serializeWorkspaceLayout(state))));
    expect(saved.tabs[0]?.layout).toEqual({ type: "pane", pane: { id: "a", kind: "remote-terminal", hostId: "kept", durable } });
    const restored = restoreWorkspaceLayout(saved, [host], "layout");
    expect(tabPanes(restored.tabs[0]!)[0]).toMatchObject({ id: "a", kind: "remote-terminal", durable, restoreConnection: "manual" });

    const ended = tabsReducer(restored, { type: "durableTerminal", paneId: "a", durable: undefined });
    expect(serializeWorkspaceLayout(ended).tabs[0]?.layout).toEqual(remote("a", "kept"));
  });

  it("is dropped when the saved one is not a Durable Terminal id and offset", () => {
    for (const bad of [
      { id: "0123456789ABCDEF", from: 0 },
      { id: "../../etc/passwd", from: 0 },
      { id: "0123456789abcdef", from: -1 },
      { id: "0123456789abcdef", from: 1.5 },
      { id: "0123456789abcdef" },
      "0123456789abcdef",
    ]) {
      const raw = { activeId: "work", tabs: [{ id: "work", activePaneId: "a", layout: { type: "pane", pane: { id: "a", kind: "remote-terminal", hostId: "kept", durable: bad } } }] };
      expect(workspaceLayoutSetting.parse(raw).tabs[0]?.layout, JSON.stringify(bad)).toEqual(remote("a", "kept"));
    }
  });

  it("keeps the check value of its Shell integration hook, and drops one that is not a check value", () => {
    const checked = { ...durable, check: "0123456789abcdef0123456789abcdef" };
    let state = tabsReducer(emptyTabs, { type: "open", tabId: "work", pane: newPane({ kind: "remote-terminal", host }, "a") });
    state = tabsReducer(state, { type: "durableTerminal", paneId: "a", durable });
    state = tabsReducer(state, { type: "durableTerminal", paneId: "a", durable: checked });
    const saved = workspaceLayoutSetting.parse(JSON.parse(JSON.stringify(serializeWorkspaceLayout(state))));
    expect(tabPanes(restoreWorkspaceLayout(saved, [host], "layout").tabs[0]!)[0]).toMatchObject({ durable: checked });

    for (const check of ["0123456789ABCDEF0123456789ABCDEF", "0123", 7]) {
      const raw = { activeId: "work", tabs: [{ id: "work", activePaneId: "a", layout: { type: "pane", pane: { id: "a", kind: "remote-terminal", hostId: "kept", durable: { ...durable, check } } } }] };
      expect(workspaceLayoutSetting.parse(raw).tabs[0]?.layout, JSON.stringify(check)).toEqual({ type: "pane", pane: { id: "a", kind: "remote-terminal", hostId: "kept", durable } });
    }
  });

  it("is not copied to a duplicated tab, which starts shells of its own", () => {
    let state = tabsReducer(emptyTabs, { type: "open", tabId: "work", pane: newPane({ kind: "remote-terminal", host }, "a") });
    state = tabsReducer(state, { type: "durableTerminal", paneId: "a", durable });
    state = tabsReducer(state, { type: "duplicateTab", id: "work", tabId: "copy", paneIds: ["b"] });
    expect(tabPanes(state.tabs[1]!)[0]).not.toHaveProperty("durable");
  });
});

describe("Broadcast groups", () => {
  const temporary = { ...host, id: "temp", temporary: true } as Host;
  const twoTabs = () => {
    let state = tabsReducer(emptyTabs, { type: "open", tabId: "work", pane: local("a") });
    state = tabsReducer(state, { type: "split", orientation: "horizontal", pane: newPane({ kind: "remote-terminal", host }, "b") });
    state = tabsReducer(state, { type: "open", tabId: "quick", pane: newPane({ kind: "remote-terminal", host: temporary }, "t") });
    return tabsReducer(state, { type: "open", tabId: "other", pane: local("c") });
  };

  it("are saved with the layout, keeping only Terminals that are saved too", () => {
    const groups = [
      { id: "web", name: "Web", paneIds: ["a", "t", "c"] },
      { id: "quick", name: "Quick", paneIds: ["t"] },
    ];
    const layout = serializeWorkspaceLayout(twoTabs(), groups);
    expect(layout.broadcastGroups).toEqual([{ id: "web", name: "Web", paneIds: ["a", "c"] }]);
    expect(serializeWorkspaceLayout(twoTabs())).not.toHaveProperty("broadcastGroups");

    const saved = workspaceLayoutSetting.parse(JSON.parse(JSON.stringify(layout)));
    expect(saved.broadcastGroups).toEqual([{ id: "web", name: "Web", paneIds: ["a", "c"] }]);
  });

  it("are repaired when read: names trimmed, unknown or repeated Terminals dropped, empty groups removed", () => {
    const raw = {
      activeId: "work",
      tabs: [{ id: "work", activePaneId: "a", layout: { type: "split", orientation: "horizontal", children: [
        { ratio: 0.5, layout: pane("a") }, { ratio: 0.5, layout: pane("b") },
      ] } }],
      broadcastGroups: [
        { id: "web", name: "  Web  ", paneIds: ["a", "a", "gone", 7] },
        { id: "web", name: "Copy", paneIds: ["b"] },
        { id: "db", name: "DB", paneIds: ["a", "b"] },
        { id: "blank", name: "   ", paneIds: ["b"] },
        { id: "empty", name: "Empty", paneIds: ["gone"] },
        { id: "long", name: "x".repeat(200), paneIds: [] },
        null,
      ],
    };
    expect(workspaceLayoutSetting.parse(raw).broadcastGroups).toEqual([
      { id: "web", name: "Web", paneIds: ["a"] },
      { id: "db", name: "DB", paneIds: ["b"] },
    ]);
    expect(workspaceLayoutSetting.parse({ ...raw, broadcastGroups: "web" })).not.toHaveProperty("broadcastGroups");
    const long = { ...raw, broadcastGroups: [{ id: "long", name: "x".repeat(200), paneIds: ["a"] }] };
    expect(workspaceLayoutSetting.parse(long).broadcastGroups?.[0]?.name).toHaveLength(60);
  });

  it("are restored for the Terminals that come back, and not at all when tabs are not restored", () => {
    const raw = {
      activeId: "work",
      tabs: [{ id: "work", activePaneId: "a", layout: { type: "split", orientation: "horizontal", children: [
        { ratio: 0.5, layout: pane("a") }, { ratio: 0.5, layout: remote("b", "deleted") },
      ] } }],
      broadcastGroups: [{ id: "web", name: "Web", paneIds: ["a", "b"] }, { id: "db", name: "DB", paneIds: ["b"] }],
    };
    const saved = workspaceLayoutSetting.parse(raw);
    expect(restoreBroadcastGroups(saved, restoreWorkspaceLayout(saved, [host], "layout")))
      .toEqual([{ id: "web", name: "Web", paneIds: ["a"] }]);
    expect(restoreBroadcastGroups(saved, restoreWorkspaceLayout(saved, [host], "none"))).toEqual([]);
  });
});

describe("an SFTP tab's linked browsing", () => {
  it("is saved with the tab, kept through a restart, and saves nothing while off", () => {
    let state = tabsReducer(emptyTabs, { type: "open", tabId: "files", pane: newPane({ kind: "sftp", host }, "a") });
    const off = state;
    state = tabsReducer(state, { type: "sftpLinked", paneId: "a", linked: true });
    expect(tabsReducer(state, { type: "sftpLinked", paneId: "a", linked: true })).toBe(state);

    const saved = workspaceLayoutSetting.parse(JSON.parse(JSON.stringify(serializeWorkspaceLayout(state))));
    expect(saved.tabs[0]?.layout).toEqual({ type: "pane", pane: { id: "a", kind: "sftp", hostId: "kept", linked: true } });
    const restored = restoreWorkspaceLayout(saved, [host], "layout");
    expect(tabPanes(restored.tabs[0]!)[0]).toMatchObject({ id: "a", kind: "sftp", linked: true });

    expect(serializeWorkspaceLayout(off).tabs[0]?.layout).toEqual({ type: "pane", pane: { id: "a", kind: "sftp", hostId: "kept" } });
    const unlinked = tabsReducer(state, { type: "sftpLinked", paneId: "a", linked: false });
    expect(serializeWorkspaceLayout(unlinked).tabs[0]?.layout).toEqual({ type: "pane", pane: { id: "a", kind: "sftp", hostId: "kept" } });
    const raw = { activeId: "files", tabs: [{ id: "files", activePaneId: "a", layout: { type: "pane", pane: { id: "a", kind: "sftp", hostId: "kept", linked: "yes" } } }] };
    expect(workspaceLayoutSetting.parse(raw).tabs[0]?.layout).toEqual({ type: "pane", pane: { id: "a", kind: "sftp", hostId: "kept" } });
  });
});
