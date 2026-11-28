import { paneNeighbors, paneResizeStep, resizePaneInDirection } from "@/features/workspace/pane-layout";
import {
  activePane,
  activeTab,
  tabOfPane,
  tabsReducer,
  type Pane,
  type PaneLayout,
  type SplitOrientation,
  type Tab,
  type TabsAction,
  type TabsState,
} from "@/features/workspace/tabs";
import type { TmuxAction } from "@/lib/ipc/terminal";

/** What to ask the tmux view in pane `view` (by `tmuxViews`) to do. */
export interface TmuxRequest {
  view: string;
  actions: TmuxAction[];
}

type TmuxPane = Extract<Pane, { kind: "tmux-pane" }>;

/**
 * What tmux should do for `action` on a tmux window's tab, or `undefined` when the action is the
 * app's alone. tmux owns those tabs' layout: the reducer leaves splits, closes, renames, resizes
 * and rearranging to it and shows the layout tmux reports afterwards; focus moves at once in the
 * app and is told to tmux.
 */
export function tmuxRequestFor(state: TabsState, action: TabsAction): TmuxRequest | undefined {
  const actions = (tab: Tab | undefined, made: (tab: Tab & { tmux: NonNullable<Tab["tmux"]> }) => TmuxAction[] | undefined) => {
    if (!tab?.tmux) return undefined;
    const list = made(tab as Tab & { tmux: NonNullable<Tab["tmux"]> });
    return list && list.length > 0 ? { view: tab.tmux.view, actions: list } : undefined;
  };
  switch (action.type) {
    case "split": {
      const tab = action.paneId === undefined ? activeTab(state) : tabOfPane(state, action.paneId);
      return actions(tab, (tab) => {
        const pane = tmuxPaneIn(tab, action.paneId ?? tab.activePaneId);
        return pane && [{ type: "splitPane", pane: pane.tmuxPane, orientation: action.orientation }];
      });
    }
    case "closePane":
      return actions(tabOfPane(state, action.paneId), (tab) => {
        const pane = tmuxPaneIn(tab, action.paneId);
        return pane && [{ type: "killPane", pane: pane.tmuxPane }];
      });
    case "close":
      return actions(state.tabs.find((tab) => tab.id === action.id), (tab) =>
        tab.locked ? undefined : [{ type: "killWindow", window: tab.tmux.window }]);
    case "renameTab":
      return actions(state.tabs.find((tab) => tab.id === action.id), (tab) =>
        [{ type: "renameWindow", window: tab.tmux.window, name: action.title.trim() }]);
    case "resizeSplit":
      return actions(state.tabs.find((tab) => tab.id === action.tabId), (tab) => {
        if (tab.paneMaximized) return undefined;
        const split = nodeAt(tab.layout, action.path);
        if (split?.type !== "split") return undefined;
        const before = split.children[action.after]?.layout;
        const after = split.children[action.after + 1]?.layout;
        if (!before || !after) return undefined;
        const horizontal = split.orientation === "horizontal";
        const extent = (layout: PaneLayout) => horizontal ? cells(layout).cols : cells(layout).rows;
        const combined = extent(before) + extent(after);
        const size = Math.min(combined - 1, Math.max(1, Math.round(action.fraction * combined)));
        const pane = edgePane(before, split.orientation);
        return pane && [{
          type: "resizePaneTo", pane: pane.tmuxPane, cols: horizontal ? size : undefined, rows: horizontal ? undefined : size,
        }];
      });
    case "resizePane":
      return actions(activeTab(state), (tab) => {
        const pane = tmuxPaneIn(tab, tab.activePaneId);
        if (tab.paneMaximized || !pane || resizePaneInDirection(tab.layout, pane.id, action.direction) === tab.layout) return undefined;
        const size = cells(tab.layout);
        const extent = action.direction === "left" || action.direction === "right" ? size.cols : size.rows;
        return [{ type: "resizePane", pane: pane.tmuxPane, direction: action.direction, cells: Math.max(1, Math.round(extent * paneResizeStep)) }];
      });
    case "swapPane":
      return actions(activeTab(state), (tab) => {
        const source = tmuxPaneIn(tab, tab.activePaneId);
        const neighbor = paneNeighbors(tab.layout, tab.activePaneId)[action.direction];
        const target = neighbor?.kind === "tmux-pane" ? neighbor : undefined;
        return source && target && [{ type: "swapPane", source: source.tmuxPane, target: target.tmuxPane }];
      });
    case "movePane":
      return actions(tabOfPane(state, action.paneId), (tab) => {
        const source = tmuxPaneIn(tab, action.paneId);
        const target = tmuxPaneIn(tab, action.targetPaneId);
        if (!source || !target || source === target) return undefined;
        return [action.zone === "center"
          ? { type: "swapPane", source: source.tmuxPane, target: target.tmuxPane }
          : { type: "movePane", source: source.tmuxPane, target: target.tmuxPane, side: action.zone }];
      });
    case "activate":
    case "cycle":
    case "focusPane":
    case "cyclePane":
    case "focusPaneInDirection":
    case "focusPaneNumber":
      return focusRequest(state, tabsReducer(state, action));
    default:
      return undefined;
  }
}

/** The window and pane focus moved to, when they are a tmux window's. */
function focusRequest(before: TabsState, after: TabsState): TmuxRequest | undefined {
  const tab = activeTab(after);
  if (!tab?.tmux) return undefined;
  const actions: TmuxAction[] = [];
  if (tab.id !== before.activeId) actions.push({ type: "selectWindow", window: tab.tmux.window });
  const previous = before.tabs.find(({ id }) => id === tab.id);
  const pane = activePane(tab);
  if (previous && previous.activePaneId !== tab.activePaneId && pane.kind === "tmux-pane") {
    actions.push({ type: "selectPane", pane: pane.tmuxPane });
  }
  return actions.length > 0 ? { view: tab.tmux.view, actions } : undefined;
}

function tmuxPaneIn(tab: Tab, paneId: string): TmuxPane | undefined {
  const find = (layout: PaneLayout): Pane | undefined => layout.type === "pane"
    ? layout.pane.id === paneId ? layout.pane : undefined
    : layout.children.map((child) => find(child.layout)).find(Boolean);
  const pane = find(tab.layout);
  return pane?.kind === "tmux-pane" ? pane : undefined;
}

function nodeAt(layout: PaneLayout, path: readonly number[]): PaneLayout | undefined {
  let node: PaneLayout | undefined = layout;
  for (const index of path) node = node?.type === "split" ? node.children[index]?.layout : undefined;
  return node;
}

/** A layout's size in tmux's cells: its panes' sizes plus the one-cell borders tmux draws between them. */
export function cells(layout: PaneLayout): { cols: number; rows: number } {
  if (layout.type === "pane") {
    return layout.pane.kind === "tmux-pane" ? { cols: layout.pane.cols, rows: layout.pane.rows } : { cols: 0, rows: 0 };
  }
  const sizes = layout.children.map((child) => cells(child.layout));
  const along = (key: "cols" | "rows") => sizes.reduce((sum, size) => sum + size[key], sizes.length - 1);
  const across = (key: "cols" | "rows") => Math.max(...sizes.map((size) => size[key]));
  return layout.orientation === "horizontal"
    ? { cols: along("cols"), rows: across("rows") }
    : { cols: across("cols"), rows: along("rows") };
}

/**
 * A pane whose nearest split running `orientation` is the one `layout` is a child of: tmux
 * resizes that child when the pane is resized that way. `undefined` when every pane sits in a
 * nearer split of that orientation.
 */
function edgePane(layout: PaneLayout, orientation: SplitOrientation): TmuxPane | undefined {
  if (layout.type === "pane") return layout.pane.kind === "tmux-pane" ? layout.pane : undefined;
  if (layout.orientation === orientation) return undefined;
  for (const child of layout.children) {
    const pane = edgePane(child.layout, orientation);
    if (pane) return pane;
  }
  return undefined;
}
