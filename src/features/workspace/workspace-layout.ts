import type { TabNotify } from "@/features/notifications/notification-policy";
import { defineSection } from "@/lib/storage";
import { isTemporaryHost, type Host } from "@/lib/ipc/hosts";
import type { DurableTerminalRef, TmuxSessionRef } from "@/lib/ipc/terminal";
import { ansiHues } from "@/theme/monogram-ink";
import { parseLocalShellId } from "@/features/terminal/terminal-prefs";
import type { BroadcastGroup } from "./broadcast";
import { layoutPanes, maxPanesPerTab, queueShownTab, startupTabs, tabPanes, type Pane, type PaneLayout, type Tab, type TabsState } from "./tabs";
import type { RestoreTabs } from "./workspace-prefs";

/** tmux panes are live views of a tmux view and are never saved. */
type HostedPaneKind = Exclude<Extract<Pane, { host: unknown }>["kind"], "tmux-pane">;

export type SavedPane = { id: string } & (
  | { kind: "home" | "settings" | "transfers" }
  | { kind: "local-terminal"; cwd?: string; shellId?: string }
  | { kind: Exclude<HostedPaneKind, "remote-terminal" | "sftp">; hostId: string }
  /** `linked`: the SFTP tab's linked browsing is on. */
  | { kind: "sftp"; hostId: string; linked?: true }
  /** `durable`: the Durable Terminal to attach to again (ADR 0004); `tmuxSession`: the tmux session its tmux view showed. */
  | { kind: "remote-terminal"; hostId: string; durable?: DurableTerminalRef; tmuxSession?: TmuxSessionRef }
);

/** A tab as saved: its layout, title, colour, lock and notifications, never live state. */
export type SavedTab = Omit<Tab, "layout" | "paneMaximized" | "focusHistory"> & { layout: PaneLayout<SavedPane> };

export interface WorkspaceLayout {
  tabs: SavedTab[];
  activeId: string | null;
  /** The Window's named Broadcast groups, each with at least one saved pane; absent when there are none. */
  broadcastGroups?: BroadcastGroup[];
}

/** The longest Broadcast group name kept. */
export const maxBroadcastGroupName = 60;

/**
 * Persists layout, pane identities, Local terminal directories, remote panes' Durable Terminals
 * and the Window's Broadcast groups (only their saved panes).
 */
export function serializeWorkspaceLayout(state: TabsState, groups: readonly BroadcastGroup[] = []): WorkspaceLayout {
  const tabs = state.tabs.flatMap((tab) => serializeTab(tab) ?? []);
  const activeId = tabs.some((tab) => tab.id === state.activeId) ? state.activeId : tabs[0]?.id ?? null;
  const saved = new Set(tabs.flatMap((tab) => layoutPanes(tab.layout).map((pane) => pane.id)));
  return withGroups({ tabs, activeId }, keepPanes(groups, saved));
}

/** The tab as saved; `undefined` when none of its panes is kept (only Temporary Hosts, or a tmux window). */
export function serializeTab({ id, activePaneId, layout, customTitle, color, locked, notify, tmux }: Tab): SavedTab | undefined {
  if (tmux) return undefined;
  const saved = serializeLayout(layout);
  if (!saved) return undefined;
  const panes = layoutPanes(saved);
  const active = panes.find((pane) => pane.id === activePaneId) ?? panes[0]!;
  return { id, activePaneId: active.id, layout: saved, customTitle, color, locked, notify };
}

function keepPanes(groups: readonly BroadcastGroup[], paneIds: ReadonlySet<string>): BroadcastGroup[] {
  return groups.flatMap((group) => {
    const kept = group.paneIds.filter((id) => paneIds.has(id));
    return kept.length === 0 ? [] : [{ ...group, paneIds: kept }];
  });
}

function withGroups(layout: WorkspaceLayout, groups: BroadcastGroup[]): WorkspaceLayout {
  return groups.length > 0 ? { ...layout, broadcastGroups: groups } : layout;
}

/** The saved Broadcast groups, keeping only the panes `restored` brought back. */
export function restoreBroadcastGroups(saved: WorkspaceLayout, restored: TabsState): BroadcastGroup[] {
  return keepPanes(saved.broadcastGroups ?? [], new Set(restored.tabs.flatMap(tabPanes).map((pane) => pane.id)));
}

/** Drops malformed groups, repeated ids, unknown panes and a pane's later memberships, and empty groups. */
function parseBroadcastGroups(raw: unknown, paneIds: ReadonlySet<string>): BroadcastGroup[] {
  if (!Array.isArray(raw)) return [];
  const ids = new Set<string>();
  const members = new Set<string>();
  return raw.flatMap((group): BroadcastGroup[] => {
    if (!isRecord(group) || !isId(group.id) || ids.has(group.id) || typeof group.name !== "string") return [];
    const name = group.name.trim().slice(0, maxBroadcastGroupName);
    if (!name || !Array.isArray(group.paneIds)) return [];
    const kept = group.paneIds.filter((id): id is string => {
      if (typeof id !== "string" || !paneIds.has(id) || members.has(id)) return false;
      members.add(id);
      return true;
    });
    if (kept.length === 0) return [];
    ids.add(group.id);
    return [{ id: group.id, name, paneIds: kept }];
  });
}

function serializeLayout(layout: PaneLayout): PaneLayout<SavedPane> | undefined {
  if (layout.type === "split") {
    const children = layout.children.flatMap(({ ratio, layout }) => {
      const saved = serializeLayout(layout);
      return saved ? [{ ratio, layout: saved }] : [];
    });
    return children.length === layout.children.length ? { ...layout, children } : repairSplit(layout.orientation, children);
  }
  const { pane } = layout;
  const { id } = pane;
  if (("host" in pane && isTemporaryHost(pane.host)) || pane.kind === "tmux-pane") return undefined;
  if (pane.kind === "local-terminal") {
    const { cwd, shellId } = pane;
    return { type: "pane", pane: {
      id,
      kind: pane.kind,
      ...(cwd === undefined ? {} : { cwd }),
      ...(shellId === undefined ? {} : { shellId }),
    } };
  }
  if (pane.kind === "remote-terminal") {
    const { durable, tmuxSession } = pane;
    return { type: "pane", pane: {
      id, kind: pane.kind, hostId: pane.host.id, ...(durable ? { durable } : {}), ...(tmuxSession ? { tmuxSession } : {}),
    } };
  }
  if (pane.kind === "sftp") {
    return { type: "pane", pane: { id, kind: pane.kind, hostId: pane.host.id, ...(pane.linked ? { linked: true as const } : {}) } };
  }
  return { type: "pane", pane: "host" in pane ? { id, kind: pane.kind, hostId: pane.host.id } : { id, kind: pane.kind } };
}

export const workspaceLayoutSetting = defineSection<WorkspaceLayout>("workspace", { tabs: [], activeId: null }, (raw) => {
  if (!isRecord(raw) || !Array.isArray(raw.tabs)) return { tabs: [], activeId: null };

  const tabs: WorkspaceLayout["tabs"] = [];
  const tabIds = new Set<string>();
  const paneIds = new Set<string>();
  let transfersSeen = false;
  for (const tab of raw.tabs) {
    if (!isRecord(tab) || !isId(tab.id) || tabIds.has(tab.id)) continue;
    let remaining = maxPanesPerTab;
    const readPane = (raw: unknown) => {
      const pane = parsePane(raw);
      if (!pane || remaining === 0 || paneIds.has(pane.id)) return undefined;
      if (pane.kind === "transfers") {
        if (transfersSeen) return undefined;
        transfersSeen = true;
      }
      remaining--;
      paneIds.add(pane.id);
      return { type: "pane" as const, pane };
    };
    const layout = parseLayout(tab.layout, readPane, 0) ?? parseFlatLayout(tab, readPane);
    if (!layout) continue;

    const panes = layoutPanes(layout);
    const activePaneId = panes.find((pane) => pane.id === tab.activePaneId)?.id ?? panes[0]!.id;
    const customTitle = typeof tab.customTitle === "string" ? tab.customTitle.trim() || undefined : undefined;
    const color = ansiHues.find((hue) => hue === tab.color);
    const locked = typeof tab.locked === "boolean" ? tab.locked : undefined;
    const notify = parseNotify(tab.notify);
    tabs.push({ id: tab.id, activePaneId, layout, customTitle, color, locked, notify });
    tabIds.add(tab.id);
  }
  const activeId = isId(raw.activeId) && tabIds.has(raw.activeId) ? raw.activeId : tabs[0]?.id ?? null;
  return withGroups({ tabs, activeId }, parseBroadcastGroups(raw.broadcastGroups, paneIds));
});

function parseNotify(raw: unknown): TabNotify | undefined {
  if (!isRecord(raw)) return undefined;
  const notify: TabNotify = {};
  if (raw.finish === true) notify.finish = true;
  if (raw.output === true) notify.output = true;
  return Object.keys(notify).length ? notify : undefined;
}

type ReadPane = (raw: unknown) => PaneLayout<SavedPane> | undefined;
type LayoutChild<P> = { layout: PaneLayout<P>; ratio: number };

function parsePane(raw: unknown): SavedPane | undefined {
  if (!isRecord(raw) || !isId(raw.id)) return undefined;
  const { id, kind } = raw;
  switch (kind) {
    case "home":
    case "settings":
    case "transfers":
      return { id, kind };
    case "local-terminal": {
      const { cwd } = raw;
      const shellId = parseLocalShellId(raw.shellId);
      const pane: SavedPane = { id, kind };
      if (typeof cwd === "string" && cwd.startsWith("/") && !cwd.includes("\0")) pane.cwd = cwd;
      if (shellId !== undefined) pane.shellId = shellId;
      return pane;
    }
    case "remote-terminal":
    case "sftp":
    case "port-forwards": {
      const hostId = isId(raw.hostId) ? raw.hostId : isRecord(raw.host) ? raw.host.id : undefined;
      if (!isId(hostId)) return undefined;
      if (kind === "sftp") return { id, kind, hostId, ...(raw.linked === true ? { linked: true as const } : {}) };
      if (kind !== "remote-terminal") return { id, kind, hostId };
      const durable = parseDurable(raw.durable);
      const tmuxSession = parseTmuxSession(raw.tmuxSession);
      return { id, kind, hostId, ...(durable ? { durable } : {}), ...(tmuxSession ? { tmuxSession } : {}) };
    }
  }
}

/**
 * A Durable Terminal id is 16 lowercase hex digits; its offset a whole number of bytes; its
 * Shell integration check value, if any, 32 lowercase hex digits.
 */
function parseDurable(raw: unknown): DurableTerminalRef | undefined {
  if (!isRecord(raw) || typeof raw.id !== "string" || !/^[0-9a-f]{16}$/.test(raw.id)) return undefined;
  const { from, check } = raw;
  if (typeof from !== "number" || !Number.isSafeInteger(from) || from < 0) return undefined;
  const checked = typeof check === "string" && /^[0-9a-f]{32}$/.test(check);
  return { id: raw.id, from, ...(checked && { check }) };
}

/** A tmux session as tmux reported it: an absolute socket path and whole numbers. */
function parseTmuxSession(raw: unknown): TmuxSessionRef | undefined {
  if (!isRecord(raw) || typeof raw.socket !== "string" || !raw.socket.startsWith("/")) return undefined;
  const { server, session, created } = raw;
  const whole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (!whole(server) || !whole(session) || !whole(created)) return undefined;
  return { socket: raw.socket, server, session, created };
}

function parseLayout(raw: unknown, readPane: ReadPane, depth: number): PaneLayout<SavedPane> | undefined {
  if (!isRecord(raw) || depth > maxPanesPerTab) return undefined;
  if (raw.type === "pane") return readPane(raw.pane);
  if (raw.type !== "split" || !Array.isArray(raw.children)) return undefined;

  const children = raw.children.flatMap((child): LayoutChild<SavedPane>[] => {
    if (!isRecord(child)) return [];
    const layout = parseLayout(child.layout, readPane, depth + 1);
    return layout ? [{ layout, ratio: positiveRatio(child.ratio) }] : [];
  });
  return repairSplit(raw.orientation, children);
}

function parseFlatLayout(tab: Record<string, unknown>, readPane: ReadPane): PaneLayout<SavedPane> | undefined {
  if (!Array.isArray(tab.panes)) return undefined;
  const ratios: unknown[] = Array.isArray(tab.ratios) ? tab.ratios : [];
  const children = tab.panes.flatMap((pane, index): LayoutChild<SavedPane>[] => {
    const layout = readPane(pane);
    return layout ? [{ layout, ratio: positiveRatio(ratios[index]) }] : [];
  });
  return repairSplit(tab.orientation, children);
}

/** Empty branches are dropped, single children are promoted, and unusable sizes become equal. */
function repairSplit<P>(orientation: unknown, children: LayoutChild<P>[]): PaneLayout<P> | undefined {
  if (children.length < 2) return children[0]?.layout;
  const total = children.reduce((sum, child) => sum + child.ratio, 0);
  const valid = Number.isFinite(total) && children.every((child) => child.ratio / total > 0);
  return {
    type: "split",
    orientation: orientation === "vertical" ? "vertical" : "horizontal",
    children: children.map((child) => ({ ...child, ratio: valid ? child.ratio / total : 1 / children.length })),
  };
}

function positiveRatio(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function isId(value: unknown): value is string {
  return typeof value === "string" && /^\S+$/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Resolves saved Host ids against the current Host list and repairs the resulting gaps. */
export function restoreWorkspaceLayout(saved: WorkspaceLayout, hosts: readonly Host[], mode: RestoreTabs): TabsState {
  if (mode === "none") return startupTabs();

  const byId = new Map(hosts.map((host) => [host.id, host]));
  let order = 0;
  const tabs = saved.tabs.flatMap((tab) => restoreTab(tab, byId, mode, () => order++) ?? []);
  const first = tabs[0];
  if (!first) return startupTabs();
  const activeId = tabs.some((tab) => tab.id === saved.activeId) ? saved.activeId : first.id;
  return queueShownTab({ tabs, activeId });
}

/**
 * One saved tab with its Hosts resolved, its remote panes disconnected and waiting to connect by
 * `mode`: in the startup queue at `nextOrder()` for `connect`, once their tab is shown for
 * `connectOnSwitch` (see `queueShownTab`), else for a click. Panes whose Host is gone, or that
 * `skip` refuses, are left out; `undefined` when none is left.
 */
export function restoreTab(
  tab: SavedTab,
  hosts: ReadonlyMap<string, Host>,
  mode: RestoreTabs,
  nextOrder: () => number,
  skip?: (pane: Pane) => boolean,
): Tab | undefined {
  function restorePane(pane: SavedPane): Pane | undefined {
    if (!("hostId" in pane)) return pane;
    const host = hosts.get(pane.hostId);
    if (!host) return undefined;
    const { id, kind } = pane;
    if (kind === "port-forwards") return { id, kind, host };
    const restoreConnection = mode === "connect" ? { order: nextOrder() }
      : mode === "connectOnSwitch" ? "whenShown" : "manual";
    const durable = pane.kind === "remote-terminal" ? pane.durable : undefined;
    const tmuxSession = pane.kind === "remote-terminal" ? pane.tmuxSession : undefined;
    const linked = pane.kind === "sftp" && pane.linked;
    return {
      id, kind, host, status: "disconnected", restoreConnection, ...(durable ? { durable } : {}), ...(tmuxSession ? { tmuxSession } : {}),
      ...(linked ? { linked } : {}),
    };
  }
  function restoreLayout(layout: PaneLayout<SavedPane>): PaneLayout | undefined {
    if (layout.type === "split") {
      const children = layout.children.flatMap(({ layout, ratio }) => {
        const restored = restoreLayout(layout);
        return restored ? [{ layout: restored, ratio }] : [];
      });
      return children.length === layout.children.length
        ? { ...layout, children }
        : repairSplit(layout.orientation, children);
    }
    const pane = restorePane(layout.pane);
    return pane && !skip?.(pane) ? { type: "pane", pane } : undefined;
  }

  const layout = restoreLayout(tab.layout);
  if (!layout) return undefined;
  const panes = layoutPanes(layout);
  const activePaneId = panes.find((pane) => pane.id === tab.activePaneId)?.id ?? panes[0]!.id;
  return { ...tab, layout, activePaneId };
}
