import type { Host } from "@/lib/ipc/hosts";
import { layoutPanes, nextQueuedOrder, openDuplicate, tabsReducer, type PaneLayout, type TabsAction, type TabsState } from "./tabs";
import { restoreTab, serializeTab, type SavedPane, type SavedTab } from "./workspace-layout";
import type { RestoreTabs } from "./workspace-prefs";

/**
 * Reopening closed tabs: a Window keeps the last `maxClosedTabs` tabs it closed, in memory only,
 * each as its saved description (the same as the saved workspace: no live state, Hosts by id).
 * Reopening one goes through the restore path (`restoreTab`). Temporary Hosts' panes are never
 * kept, and nothing is kept in privacy mode.
 */

export const maxClosedTabs = 10;

export interface ClosedTab {
  tab: SavedTab;
  /** Where it was in the tab strip. */
  index: number;
}

export interface WorkspaceState extends TabsState {
  /** Most recently closed first. */
  closedTabs?: readonly ClosedTab[];
  /** Set in privacy mode: closed tabs are not kept. */
  closedTabsOff?: true;
}

export type WorkspaceAction =
  | TabsAction
  /** Reopens the most recently closed tab with the current Host list, connecting by `mode`. */
  | { type: "reopenClosedTab"; hosts: readonly Host[]; mode: RestoreTabs }
  /** Off in privacy mode: forgets the closed tabs and keeps no more. */
  | { type: "keepClosedTabs"; keep: boolean };

/** Every pane id the closed tabs hold, most recently closed first. */
export function closedTabPaneIds(closedTabs: readonly ClosedTab[] = []): string[] {
  return closedTabs.flatMap(({ tab }) => layoutPanes(tab.layout).map((pane) => pane.id));
}

export function workspaceReducer(state: WorkspaceState, action: WorkspaceAction): WorkspaceState {
  switch (action.type) {
    case "keepClosedTabs":
      if (action.keep) return state.closedTabsOff ? withClosed({ ...state, closedTabsOff: undefined }, undefined) : state;
      return state.closedTabsOff ? state : withClosed({ ...state, closedTabsOff: true }, undefined);
    case "reopenClosedTab":
      return reopen(state, action.hosts, action.mode);
  }
  const next: WorkspaceState = tabsReducer(state, action);
  // Tabs that moved go on elsewhere: in another Window, or inside another tab.
  if (next === state || state.closedTabsOff || action.type === "removeMovedTab" || action.type === "moveTabToPane") return next;
  const open = new Set(next.tabs.map((tab) => tab.id));
  const closed = state.tabs.flatMap((tab, index): ClosedTab[] => {
    if (open.has(tab.id)) return [];
    const saved = serializeTab(tab);
    if (!saved) return [];
    const ended = "endDurable" in action && action.endDurable === true;
    return [{ tab: ended ? { ...saved, layout: withoutDurable(saved.layout) } : saved, index }];
  });
  if (closed.length === 0) return next;
  return withClosed(next, [...closed.reverse(), ...(state.closedTabs ?? [])].slice(0, maxClosedTabs));
}

function reopen(state: WorkspaceState, hosts: readonly Host[], mode: RestoreTabs): WorkspaceState {
  const [closed, ...rest] = state.closedTabs ?? [];
  if (!closed) return state;
  let order = nextQueuedOrder(state.tabs);
  const tab = restoreTab(closed.tab, new Map(hosts.map((host) => [host.id, host])), mode, () => order++,
    (pane) => openDuplicate(state, pane) !== undefined);
  const remaining = withClosed(state, rest);
  if (!tab) return remaining;
  const tabs = [...state.tabs];
  tabs.splice(Math.min(closed.index, tabs.length), 0, tab);
  return tabsReducer({ ...remaining, tabs }, { type: "activate", id: tab.id });
}

function withClosed(state: WorkspaceState, closedTabs: readonly ClosedTab[] | undefined): WorkspaceState {
  const next = { ...state, closedTabs: closedTabs?.length ? closedTabs : undefined };
  if (!next.closedTabs) delete next.closedTabs;
  if (!next.closedTabsOff) delete next.closedTabsOff;
  return next;
}

/** A tab closed with End: its Durable Terminals are gone, so its panes start new shells. */
function withoutDurable(layout: PaneLayout<SavedPane>): PaneLayout<SavedPane> {
  if (layout.type === "split") {
    return { ...layout, children: layout.children.map((child) => ({ ...child, layout: withoutDurable(child.layout) })) };
  }
  if (layout.pane.kind !== "remote-terminal" || !layout.pane.durable) return layout;
  const { id, kind, hostId } = layout.pane;
  return { type: "pane", pane: { id, kind, hostId } };
}
