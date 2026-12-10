import { hostHue } from "@/features/hosts/hostHue";
import type { TabNotify } from "@/features/notifications/notification-policy";
import { defaultTitleTemplate, type TerminalExitBehavior, type TerminalTitleSource } from "@/features/terminal/terminal-prefs";
import { isTemporaryHost, type Host } from "@/lib/ipc/hosts";
import type { SshLinkTarget } from "@/lib/ipc/launches";
import type { DurableTerminalRef, TerminalId, TmuxSessionRef } from "@/lib/ipc/terminal";
import type { AnsiHue } from "@/theme/monogram-ink";
import { paneCounts, type TmuxLayout } from "@/features/tmux/tmux-layout";
import { paneInDirection, paneNeighbors, resizePaneInDirection, resizePaneLayout, type PaneDirection, type SplitResize } from "./pane-layout";
import { workspaceHostName } from "./privacy-mode";
import { evaluateTitleTemplate, type PaneTitleLive } from "./title-template";

/** A remote Terminal's link to its Host, shown as the state dot on its tab. */
export type ConnectionStatus = "connecting" | "connected" | "disconnected";

/**
 * What a pane shows. Extend this union for new kinds and add a matching case in
 * `PaneContent` (`TabPanels.tsx`).
 */
export type PaneKind =
  /** The Host vault: search, recent and every Host as a card. One per window. */
  | { kind: "home" }
  | { kind: "local-terminal"; cwd?: string; shellId?: string }
  | {
    kind: "remote-terminal";
    host: Host;
    initialCwd?: string;
    expectedTarget?: SshLinkTarget;
    /** The Durable Terminal its shell runs as, saved so a restarted app attaches to it again. */
    durable?: DurableTerminalRef;
  }
  /** `linked`: linked browsing of its local and remote panels is on (saved with the tab). */
  | { kind: "sftp"; host: Host; linked?: boolean }
  | { kind: "settings" }
  | { kind: "transfers" }
  /** A Host's Port forward rules; the panel reads the live Host by `host.id`. */
  | { kind: "port-forwards"; host: Host }
  /**
   * A tmux pane (`%<tmuxPane>`) in tmux view: `view` is the id of the remote Terminal pane tmux runs
   * in, `cols` by `rows` the size tmux gives the pane. Only `tmuxWindows` makes one.
   */
  | { kind: "tmux-pane"; host: Host; view: string; tmuxPane: number; cols: number; rows: number };

/**
 * What makes a pane one of a kind: opening another pane with the same key focuses the open
 * one. `undefined` for kinds that may be open many times.
 */
function singletonKey(pane: PaneKind): string | undefined {
  switch (pane.kind) {
    case "home":
    case "settings":
    case "transfers":
      return pane.kind;
    case "sftp":
      return `sftp:${pane.host.id}`;
    case "port-forwards":
      return `port-forwards:${pane.host.id}`;
    default:
      return undefined;
  }
}

/** Which tab a remote Terminal's dock shows: File panel, Resource panel or Command outline. */
export type TerminalDockView = "files" | "resources" | "outline";

/** One Terminal in a tab. A tab has one pane, or several side by side when split. */
export type Pane = {
  id: string;
  /** Title set by the program running in the pane (OSC 0/2), if any. */
  title?: string;
  /** Remote Terminals only. */
  status?: ConnectionStatus;
  /** The live backend Terminal attached to the pane's renderer. */
  terminalId?: TerminalId;
  /** Changes when a remote pane leaves a connected shell. */
  connectionGeneration?: number;
  /** The dock tab the user selected for this pane in this Window; Files when unset. */
  dockView?: TerminalDockView;
  /** A registered Terminal that opened on a saved Host. */
  savedHostTerminal?: boolean;
  /**
   * A restored remote pane not connected yet: waiting for a click (`manual`), for its tab to be
   * shown (`whenShown`, then it joins the queue) or for its turn in the startup queue.
   */
  restoreConnection?: "manual" | "whenShown" | { order: number };
  /** While a dropped Connection is retried: which try this is, of how many. */
  reconnecting?: ReconnectProgress;
  /** Its Durable Terminal ended (not saved: a restored pane starts a new one). */
  durableEnded?: boolean;
  /** A remote Terminal in tmux view: its tmux windows are tabs of their own (`Tab.tmux`). */
  tmuxView?: true;
  /** The tmux session its tmux view shows, saved so a new shell (after a drop or a restart) attaches to it again. */
  tmuxSession?: TmuxSessionRef;
  /** Its tmux windows' tabs when the Connection dropped, and the tab they followed: tmux view brings them back there. */
  tmuxTabs?: TmuxTabsLeft;
} & PaneKind;

/** The tabs of a tmux view that ended with its Connection, kept until it comes back (never saved). */
export interface TmuxTabsLeft {
  after: string | null;
  tabs: Tab[];
}

/** How a Terminal ended: its shell exited (`code` is `null` when unknown), or its Connection was lost for good. */
export type TerminalEnd = { type: "exit"; code: number | null } | { type: "connectionLost" };

export interface ReconnectProgress {
  attempt: number;
  attempts: number;
}

/** `horizontal` lays panes out left to right, `vertical` top to bottom. */
export type SplitOrientation = "horizontal" | "vertical";

export type PaneLayout<P = Pane> =
  | { type: "pane"; pane: P }
  | { type: "split"; orientation: SplitOrientation; children: { layout: PaneLayout<P>; ratio: number }[] };

export const maxPanesPerTab = 8;

export interface Tab {
  id: string;
  /** A nonempty tree. Closing the last pane closes an unlocked tab. */
  layout: PaneLayout;
  /** The pane with focus provides the automatic title and receives pane shortcuts. */
  activePaneId: string;
  /** Temporarily show only the focused pane without changing the layout. */
  paneMaximized?: true;
  /** Panes focused before the active one, most recent first; closing the active pane goes back to the first. */
  focusHistory?: readonly string[];
  /** A tab title that takes precedence over the focused pane's automatic title. */
  customTitle?: string;
  color?: AnsiHue;
  locked?: boolean;
  /** Desktop notifications this tab asks for; absent when it asks for none. */
  notify?: TabNotify;
  /** A tmux window (`@<window>`) of the tmux view in pane `view`; its panes are `tmux-pane`s. */
  tmux?: TmuxTab;
}

export interface TmuxTab {
  view: string;
  window: number;
  /** tmux's window name, the tab's title. */
  name: string;
  /** The pane tmux last said was active, so only a change in tmux moves focus. */
  activePane?: number;
}

/**
 * What each tmux pane needs besides its cells (padding, scrollbar), in cells: added to each pane's
 * share of a tmux window's tab, so every pane has room for the cells tmux gives it.
 */
export interface TmuxPaneChrome {
  cols: number;
  rows: number;
}

/** A tmux window as tmux view reports it (`tmuxWindows`). */
export interface TmuxWindow {
  id: number;
  name: string;
  layout: TmuxLayout;
  activePane?: number;
}

export interface TabsState {
  tabs: Tab[];
  activeId: string | null;
  /** Tabs active before the active one, most recent first; closing the active tab goes back to the first. */
  tabHistory?: readonly string[];
}

export type TabMenuAction =
  | { type: "renameTab"; id: string; title: string }
  | { type: "setTabColor"; id: string; color: AnsiHue | undefined }
  | { type: "setTabLocked"; id: string; locked: boolean }
  | { type: "setTabNotify"; id: string; event: keyof TabNotify; on: boolean }
  | { type: "duplicateTab"; id: string; tabId: string; paneIds: string[] }
  | ({ type: "close"; id: string } & DurableEnd)
  | ({ type: "closeOthers"; id: string } & DurableEnd)
  | ({ type: "closeRight"; id: string; after?: readonly string[] } & DurableEnd);

/** On a close: the closing Durable Terminals were ended (End), not kept running. */
interface DurableEnd {
  endDurable?: true;
}

export type TabsAction =
  | TabMenuAction
  | { type: "saveTemporaryHost"; host: Host }
  | { type: "open"; tabId: string; pane: Pane }
  | { type: "activate"; id: string }
  | { type: "cycle"; step: 1 | -1 }
  | { type: "move"; id: string; to: number }
  | { type: "removeMovedTab"; id: string }
  /** A tab another Window moved here: it joins at the end and becomes the active tab. */
  | { type: "adoptMovedTab"; tab: Tab }
  | { type: "split"; orientation: SplitOrientation; pane: Pane; paneId?: string }
  | ({ type: "resizeSplit"; tabId: string } & SplitResize)
  /** Moves the divider beside the active tab's focused pane one step that way (`resizePaneInDirection`). */
  | { type: "resizePane"; direction: PaneDirection }
  | { type: "focusPane"; paneId: string }
  | { type: "cyclePane"; step: 1 | -1 }
  /** Focuses the active tab's pane next to the focused one (`paneInDirection`), ending a maximized view. */
  | { type: "focusPaneInDirection"; direction: PaneDirection }
  /** Focuses the active tab's pane at `index` in layout order (its pane number less one), ending a maximized view. */
  | { type: "focusPaneNumber"; index: number }
  | { type: "toggleMaximizePane" }
  | { type: "swapPane"; direction: PaneDirection }
  /** A pane dragged onto another pane of its tab: beside it on that side, or swapped with it in the middle. */
  | { type: "movePane"; paneId: string; targetPaneId: string; zone: PaneDropZone }
  /** A tab dragged onto a pane's edge: its panes join the target's tab on that side and the tab closes. */
  | { type: "moveTabToPane"; tabId: string; targetPaneId: string; side: PaneDirection }
  | ({ type: "closePane"; paneId: string } & DurableEnd)
  | { type: "connectRestoredPane"; paneId: string }
  | { type: "retitle"; paneId: string; title: string }
  | { type: "attachRemoteTerminal"; paneId: string; id: TerminalId | null; savedHost: boolean }
  | { type: "durableTerminal"; paneId: string; durable: DurableTerminalRef | undefined; ended?: boolean }
  | { type: "showDockView"; paneId: string; view: TerminalDockView }
  | { type: "localCwd"; paneId: string; cwd: string }
  | { type: "sftpLinked"; paneId: string; linked: boolean }
  /**
   * The remote Terminal pane entered or left tmux view; leaving closes its tmux windows' tabs.
   * `resumable`: the Connection dropped, so tmux view may come back; its tabs are kept for then
   * (`tmuxWindows` puts them back), else its session is forgotten.
   */
  | { type: "tmuxView"; paneId: string; active: boolean; resumable?: boolean }
  /** The tmux session the pane's tmux view shows; `undefined`: it could not come back, so forget it and its tabs. */
  | { type: "tmuxSession"; paneId: string; session: TmuxSessionRef | undefined }
  /**
   * The tmux windows of the tmux view in `paneId`, in tmux's order: each is a tab right after the
   * pane's tab, its panes laid out as tmux lays them out; tabs of windows not listed close.
   * `current`: tmux's current window, shown if the user is looking at this tmux view.
   */
  | { type: "tmuxWindows"; paneId: string; windows: readonly TmuxWindow[]; current?: number; chrome?: TmuxPaneChrome }
  | { type: "status"; paneId: string; status: ConnectionStatus; reconnecting?: ReconnectProgress }
  /** Closes the pane when `behavior` says so; sent before the pane's status leaves `connected`. */
  | { type: "terminalEnded"; paneId: string; end: TerminalEnd; behavior: TerminalExitBehavior };

export type PaneDropAction = Extract<TabsAction, { type: "movePane" | "moveTabToPane" }>;

export type CloseAction = Extract<TabsAction, { type: "close" | "closeOthers" | "closeRight" | "closePane" }>;

export const emptyTabs: TabsState = { tabs: [], activeId: null };

/** What the app opens with: the Home tab, no Terminal. */
export function startupTabs(): TabsState {
  return tabsReducer(emptyTabs, { type: "open", tabId: crypto.randomUUID(), pane: newPane({ kind: "home" }) });
}

/**
 * Terminals and panes that can open a Local terminal next to them, up to the tab's limit; any
 * pane of a tmux window, which tmux splits (`tmuxRequestFor`).
 */
export function canSplit(tab: Tab, paneId = tab.activePaneId): boolean {
  const panes = tabPanes(tab);
  const pane = panes.find((candidate) => candidate.id === paneId);
  if (tab.tmux) return pane?.kind === "tmux-pane";
  return panes.length < maxPanesPerTab && pane !== undefined && sharesTab(pane);
}

/** Kinds that may sit in a split tab. */
function sharesTab(pane: Pane): boolean {
  return pane.kind !== "sftp" && pane.kind !== "home" && pane.kind !== "transfers" && pane.kind !== "tmux-pane";
}

/** The tab of a tmux window in pane `view`, and the pane of a tmux pane: ids follow from tmux's. */
export const tmuxTabId = (view: string, window: number) => `tmux-${view}-w${window}`;
export const tmuxPaneId = (view: string, pane: number) => `tmux-${view}-p${pane}`;

/**
 * The pane tree of a tmux window's layout: tmux's cell sizes, plus `chrome` for each pane along
 * the split, become each split's ratios.
 */
export function tmuxPaneLayout(
  layout: TmuxLayout,
  pane: (leaf: Extract<TmuxLayout, { type: "pane" }>) => Pane,
  chrome: TmuxPaneChrome = { cols: 0, rows: 0 },
): PaneLayout {
  if (layout.type === "pane") return { type: "pane", pane: pane(layout) };
  const horizontal = layout.orientation === "horizontal";
  const size = (child: TmuxLayout) => horizontal
    ? child.cols + chrome.cols * paneCounts(child).across
    : child.rows + chrome.rows * paneCounts(child).down;
  const total = layout.children.reduce((sum, child) => sum + size(child), 0);
  return {
    type: "split",
    orientation: layout.orientation,
    children: layout.children.map((child) => ({
      ratio: total > 0 ? size(child) / total : 1 / layout.children.length,
      layout: tmuxPaneLayout(child, pane, chrome),
    })),
  };
}

/** Where a dragged pane or tab lands on a pane: beside it on one side, or in its middle (a swap, panes only). */
export type PaneDropZone = PaneDirection | "center";

/** What is being dragged onto a pane. */
export type PaneDragSource = { type: "pane"; paneId: string } | { type: "tab"; tabId: string };

/** The action dropping `source` on `targetPaneId`'s `zone` dispatches, or `undefined` when the drop is refused. */
export function paneDropAction(
  state: TabsState,
  source: PaneDragSource,
  targetPaneId: string,
  zone: PaneDropZone,
): PaneDropAction | undefined {
  const action: PaneDropAction | undefined = source.type === "pane"
    ? { type: "movePane", paneId: source.paneId, targetPaneId, zone }
    : zone === "center" ? undefined : { type: "moveTabToPane", tabId: source.tabId, targetPaneId, side: zone };
  if (action?.type === "movePane") {
    // tmux moves a tmux window's panes (`tmuxRequestFor`).
    const tab = tabOfPane(state, action.paneId);
    if (tab?.tmux) return action.paneId !== targetPaneId && tabOfPane(state, targetPaneId) === tab ? action : undefined;
  }
  return action && reduceTabs(state, action) !== state ? action : undefined;
}

/** DOM ids linking a tab to its panel (aria-controls / aria-labelledby). */
export const tabId = (id: string) => `tab-${id}`;
export const tabPanelId = (id: string) => `tabpanel-${id}`;

/** A pane for `kind`; a remote Terminal starts out connecting. */
export function newPane(kind: PaneKind, id: string = crypto.randomUUID()): Pane {
  return kind.kind === "remote-terminal" || kind.kind === "sftp" ? { id, ...kind, status: "connecting" } : { id, ...kind };
}

/** Leaves in layout order, shared by the tab UI and previous/next pane shortcuts. */
export function layoutPanes<P>(layout: PaneLayout<P>): P[] {
  return layout.type === "pane" ? [layout.pane] : layout.children.flatMap((child) => layoutPanes(child.layout));
}

export function tabPanes(tab: Tab): Pane[] {
  return layoutPanes(tab.layout);
}

/** A Tab containing a singleton view cannot be duplicated. */
export function canDuplicateTab(tab: Tab): boolean {
  return !tab.tmux && tabPanes(tab).every((pane) => singletonKey(pane) === undefined);
}

/** The startup queue position after every pane already waiting in it. */
export function nextQueuedOrder(tabs: readonly Tab[]): number {
  let order = 0;
  for (const { restoreConnection } of tabs.flatMap(tabPanes)) {
    if (typeof restoreConnection === "object") order = Math.max(order, restoreConnection.order + 1);
  }
  return order;
}

/**
 * The open pane that `pane` would duplicate: the same pane id, the same one-of-a-kind view or
 * the same Durable Terminal.
 */
export function openDuplicate(state: TabsState, pane: Pane): Pane | undefined {
  const key = singletonKey(pane);
  const durableId = pane.kind === "remote-terminal" ? pane.durable?.id : undefined;
  return state.tabs.flatMap(tabPanes).find((open) => open.id === pane.id
    || (key !== undefined && singletonKey(open) === key)
    || (durableId !== undefined && open.kind === "remote-terminal" && open.durable?.id === durableId));
}

/** The next pane in the startup queue connects once the previous attempt settles. */
export function nextRestoreConnection(tabs: readonly Tab[]): string | undefined {
  let next: { id: string; order: number } | undefined;
  for (const { id, restoreConnection } of tabs.flatMap(tabPanes)) {
    if (typeof restoreConnection === "object" && (!next || restoreConnection.order < next.order)) {
      next = { id, order: restoreConnection.order };
    }
  }
  return next?.id;
}

export function activePane(tab: Tab): Pane {
  const panes = tabPanes(tab);
  return panes.find((pane) => pane.id === tab.activePaneId) ?? panes[0]!;
}

export function activeTab(state: TabsState): Tab | undefined {
  return state.tabs.find((tab) => tab.id === state.activeId);
}

/** The Connection status the tab shows: its focused pane's, if that is a remote Terminal. */
export function tabStatus(tab: Tab): ConnectionStatus | undefined {
  return activePane(tab).status;
}

/**
 * A Durable Terminal's state as its tab shows it: `attached` while its pane is connected,
 * `detached` while the Connection is away (the shell runs on), `ended` once its shell ended.
 * Reads the active pane, then the tab's other panes.
 */
export type DurableState = "attached" | "detached" | "ended";

export function tabDurableState(tab: Tab): DurableState | undefined {
  const panes = [activePane(tab), ...tabPanes(tab)];
  for (const pane of panes) {
    if (pane.kind !== "remote-terminal") continue;
    if (pane.durable) return pane.status === "connected" ? "attached" : "detached";
    if (pane.durableEnded) return "ended";
  }
  return undefined;
}

export function tabHue(tab: Tab, savedHost?: Host): AnsiHue | undefined {
  if (tab.color) return tab.color;
  const pane = activePane(tab);
  return "host" in pane ? hostHue(savedHost ?? pane.host) : undefined;
}

/** Hosts with at least one connected Terminal, each once, in tab order. */
export function connectedHosts(state: TabsState): Host[] {
  const hosts = new Map<string, Host>();
  for (const pane of state.tabs.flatMap(tabPanes)) {
    if ((pane.kind === "remote-terminal" || pane.kind === "sftp") && pane.status === "connected" && !hosts.has(pane.host.id)) {
      hosts.set(pane.host.id, pane.host);
    }
  }
  return [...hosts.values()];
}

/** Hosts whose Terminals are retrying a dropped Connection, each once with its furthest try, in tab order. */
export function reconnectingHosts(state: TabsState): ({ host: Host } & ReconnectProgress)[] {
  const hosts = new Map<string, { host: Host } & ReconnectProgress>();
  for (const pane of state.tabs.flatMap(tabPanes)) {
    if (pane.kind !== "remote-terminal" || !pane.reconnecting) continue;
    const seen = hosts.get(pane.host.id);
    if (!seen || pane.reconnecting.attempt > seen.attempt) hosts.set(pane.host.id, { host: pane.host, ...pane.reconnecting });
  }
  return [...hosts.values()];
}

/** Every open remote Terminal pane's id; a File panel whose pane is not listed is closed. */
export function remoteTerminalPaneIds(state: TabsState): string[] {
  return state.tabs.flatMap(tabPanes).filter((pane) => pane.kind === "remote-terminal").map((pane) => pane.id);
}

export interface TabTitleTemplate {
  template: string;
  /** The focused pane's live values. */
  live?: PaneTitleLive;
}

type TabTitleKey =
  | "tabs.home" | "tabs.localTerminal" | "tabs.settings" | "tabs.portForwards" | "tabs.sftp" | "transfers.title";

/**
 * The tab's custom title or its focused pane's automatic label. In shell mode, a program's title
 * takes priority over the kind's name; in template mode a Terminal's title is `template`
 * (`evaluateTitleTemplate`), or the automatic label when that leaves nothing. Privacy mode uses
 * only automatic labels because custom and shell titles can contain connection details, shows
 * stand-ins for addresses in Host names (`workspaceHostName`), and leaves the program title and
 * command line out of a template. `ordinal` is 1-based among tabs
 * of the same kind.
 */
export function tabTitle(
  tab: Tab,
  t: (key: TabTitleKey) => string,
  ordinal: number,
  titleSource: TerminalTitleSource = "shell",
  privacyMode = false,
  template?: TabTitleTemplate,
): string {
  const pane = activePane(tab);
  if (tab.tmux) return !privacyMode && tab.tmux.name ? tab.tmux.name : automaticTitle(pane, t, ordinal, privacyMode);
  if (!privacyMode) {
    if (tab.customTitle) return tab.customTitle;
    if (titleSource === "shell" && pane.title) return pane.title;
  }
  const automatic = automaticTitle(pane, t, ordinal, privacyMode);
  if (titleSource !== "template" || (pane.kind !== "local-terminal" && pane.kind !== "remote-terminal")) return automatic;
  const live = template?.live;
  return evaluateTitleTemplate(template?.template ?? defaultTitleTemplate, {
    host: automatic,
    cwd: pane.kind === "local-terminal" ? pane.cwd : live?.cwd,
    title: privacyMode ? undefined : pane.title,
    command: privacyMode ? undefined : live?.command,
    progress: live?.progress,
  }) || automatic;
}

function automaticTitle(pane: Pane, t: (key: TabTitleKey) => string, ordinal: number, privacyMode: boolean): string {
  switch (pane.kind) {
    case "home":
      return t("tabs.home");
    case "local-terminal": {
      const name = t("tabs.localTerminal");
      return ordinal > 1 ? `${name} ${ordinal}` : name;
    }
    case "remote-terminal":
      return workspaceHostName(pane.host, privacyMode);
    case "sftp":
      return `${t("tabs.sftp")} · ${workspaceHostName(pane.host, privacyMode)}`;
    case "settings":
      return t("tabs.settings");
    case "transfers":
      return t("transfers.title");
    case "port-forwards":
      return `${t("tabs.portForwards")} · ${workspaceHostName(pane.host, privacyMode)}`;
    case "tmux-pane":
      return workspaceHostName(pane.host, privacyMode);
  }
}

/** Every change goes through here so the focus histories follow whatever moved focus. */
export function tabsReducer(state: TabsState, action: TabsAction): TabsState {
  return queueShownTab(recordFocus(state, withoutStrayTmuxTabs(reduceTabs(state, action))));
}

/** Closes the tabs of tmux windows whose tmux view ended or whose Terminal closed. */
function withoutStrayTmuxTabs(state: TabsState): TabsState {
  if (!state.tabs.some((tab) => tab.tmux)) return state;
  const views = new Set(state.tabs.flatMap(tabPanes).filter((pane) => pane.tmuxView).map((pane) => pane.id));
  const tabs = state.tabs.filter((tab) => !tab.tmux || views.has(tab.tmux.view));
  if (tabs.length === state.tabs.length) return state;
  if (tabs.some((tab) => tab.id === state.activeId)) return { ...state, tabs };
  const view = state.tabs.find((tab) => tab.id === state.activeId)?.tmux?.view;
  const back = (view === undefined ? undefined : tabs.find((tab) => tabPanes(tab).some((pane) => pane.id === view))?.id)
    ?? mostRecent(state.tabHistory, tabs.map((tab) => tab.id)) ?? tabs[0]?.id ?? null;
  return { ...state, tabs, activeId: back };
}

function tmuxWindows(state: TabsState, { paneId, windows, current, chrome }: Extract<TabsAction, { type: "tmuxWindows" }>): TabsState {
  const home = tabOfPane(state, paneId);
  const gateway = home && tabPanes(home).find((pane) => pane.id === paneId);
  if (!home || gateway?.kind !== "remote-terminal" || !gateway.tmuxView) return state;
  const shownTabs = state.tabs.filter((tab) => tab.tmux?.view === paneId);
  // Back after a drop: the tabs it had, where they were.
  const left = shownTabs.length === 0 ? gateway.tmuxTabs : undefined;
  const before = new Map((left?.tabs ?? shownTabs).map((tab) => [tab.tmux!.window, tab]));
  const opened = windows.map((window): Tab => {
    const old = before.get(window.id);
    const layout = tmuxPaneLayout(window.layout, ({ pane, cols, rows }) => ({
      id: tmuxPaneId(paneId, pane), kind: "tmux-pane", host: gateway.host, view: paneId, tmuxPane: pane, cols, rows,
    }), chrome);
    const ids = layoutPanes(layout).map((pane) => pane.id);
    const moved = window.activePane !== undefined && window.activePane !== old?.tmux?.activePane;
    const activePaneId = moved && ids.includes(tmuxPaneId(paneId, window.activePane!)) ? tmuxPaneId(paneId, window.activePane!)
      : old && ids.includes(old.activePaneId) ? old.activePaneId
        : window.activePane !== undefined && ids.includes(tmuxPaneId(paneId, window.activePane)) ? tmuxPaneId(paneId, window.activePane)
          : ids[0]!;
    return {
      ...old,
      id: tmuxTabId(paneId, window.id),
      layout,
      activePaneId,
      paneMaximized: old?.paneMaximized && layout.type === "split" ? true : undefined,
      tmux: { view: paneId, window: window.id, name: window.name, activePane: window.activePane },
    };
  });
  const rest = state.tabs.filter((tab) => tab.tmux?.view !== paneId);
  const firstOld = state.tabs.findIndex((tab) => tab.tmux?.view === paneId);
  const afterLeft = left?.after == null ? -1 : rest.findIndex((tab) => tab.id === left.after);
  // Where the tmux view's tabs were, or else right after its Terminal's tab.
  const at = firstOld !== -1 ? firstOld : afterLeft !== -1 ? afterLeft + 1 : rest.indexOf(home) + 1;
  const tabs = [...rest.slice(0, at), ...opened, ...rest.slice(at)];
  const shown = state.tabs.find((tab) => tab.id === state.activeId);
  const watching = shown === home || shown?.tmux?.view === paneId;
  const currentTab = current === undefined ? undefined : opened.find((tab) => tab.tmux!.window === current);
  let activeId = state.activeId;
  if (watching && currentTab) activeId = currentTab.id;
  else if (!tabs.some((tab) => tab.id === activeId)) activeId = currentTab?.id ?? home.id;
  const next = { ...state, tabs, activeId };
  return gateway.tmuxTabs ? updatePane(next, paneId, (pane) => withoutTmux(pane, "tmuxTabs")) : next;
}

/** The shown tab's panes that wait to be shown join the startup queue, after every pane already in it. */
export function queueShownTab<S extends TabsState>(state: S): S {
  const tab = activeTab(state);
  if (!tab || !tabPanes(tab).some((pane) => pane.restoreConnection === "whenShown")) return state;
  let order = nextQueuedOrder(state.tabs);
  const layout = mapLeaves(tab.layout, (leaf) => leaf.pane.restoreConnection === "whenShown"
    ? { ...leaf, pane: { ...leaf.pane, restoreConnection: { order: order++ } } }
    : leaf)!;
  return { ...state, tabs: state.tabs.map((t) => t === tab ? { ...tab, layout } : t) };
}

function reduceTabs(state: TabsState, action: TabsAction): TabsState {
  switch (action.type) {
    case "saveTemporaryHost": {
      const { host } = action;
      const tabs = state.tabs.map((tab) => {
        const layout = mapLeaves(tab.layout, (leaf) => {
          const { pane } = leaf;
          if (!("host" in pane) || pane.host.id !== host.id || !isTemporaryHost(pane.host)) return leaf;
          return { ...leaf, pane: { ...pane, host } };
        })!;
        return layout === tab.layout ? tab : { ...tab, layout };
      });
      return { ...state, tabs };
    }
    case "open": {
      const open = openDuplicate(state, action.pane);
      if (open) return tabsReducer(state, { type: "focusPane", paneId: open.id });
      const tab: Tab = {
        id: action.tabId,
        layout: { type: "pane", pane: action.pane },
        activePaneId: action.pane.id,
      };
      return { ...state, tabs: [...state.tabs, tab], activeId: tab.id };
    }
    case "duplicateTab":
      return duplicateTab(state, action);
    case "removeMovedTab":
      return closeTabs(state, action.id, "close", undefined, true);
    case "adoptMovedTab": {
      if (state.tabs.some((tab) => tab.id === action.tab.id)) return state;
      const movedPanes = tabPanes(action.tab);
      if (movedPanes.some((pane) => tabOfPane(state, pane.id) || openDuplicate(state, pane))) return state;
      return { ...state, tabs: [...state.tabs, action.tab], activeId: action.tab.id };
    }
    case "close":
    case "closeOthers":
      return closeTabs(state, action.id, action.type);
    case "closeRight":
      return closeTabs(state, action.id, action.type, action.after);
    case "renameTab":
      // A tmux window's tab is named by tmux.
      if (state.tabs.find((tab) => tab.id === action.id)?.tmux) return state;
      return updateTab(state, action.id, { customTitle: action.title.trim() || undefined });
    case "setTabColor":
      return updateTab(state, action.id, { color: action.color });
    case "setTabLocked":
      return updateTab(state, action.id, { locked: action.locked });
    case "setTabNotify": {
      const tab = state.tabs.find((tab) => tab.id === action.id);
      if (!tab) return state;
      const notify: TabNotify = { ...tab.notify, [action.event]: true };
      if (!action.on) delete notify[action.event];
      return updateTab(state, action.id, { notify: Object.keys(notify).length ? notify : undefined });
    }
    case "activate":
      if (!state.tabs.some((t) => t.id === action.id)) return state;
      return { ...state, activeId: action.id };
    case "cycle": {
      const count = state.tabs.length;
      if (count === 0) return state;
      const index = state.tabs.findIndex((t) => t.id === state.activeId);
      const next = state.tabs[(index + action.step + count) % count];
      return { ...state, activeId: next?.id ?? null };
    }
    case "move": {
      const from = state.tabs.findIndex((t) => t.id === action.id);
      const to = Math.max(0, Math.min(action.to, state.tabs.length - 1));
      if (from === -1 || from === to) return state;
      const tabs = [...state.tabs];
      const [moved] = tabs.splice(from, 1);
      tabs.splice(to, 0, moved!);
      return { ...state, tabs };
    }
    case "split": {
      const tab = action.paneId === undefined ? activeTab(state) : tabOfPane(state, action.paneId);
      // tmux splits a tmux window's panes.
      if (
        !tab ||
        tab.tmux ||
        !canSplit(tab, action.paneId) ||
        !sharesTab(action.pane) ||
        tabOfPane(state, action.pane.id) ||
        openDuplicate(state, action.pane)
      ) {
        return state;
      }
      const layout = replaceLeaf(tab.layout, action.paneId ?? tab.activePaneId, (pane) => ({
        type: "split",
        orientation: action.orientation,
        children: [
          { ratio: 0.5, layout: { type: "pane", pane } },
          { ratio: 0.5, layout: { type: "pane", pane: action.pane } },
        ],
      }))!;
      return { ...replaceTab(state, { ...tab, layout, activePaneId: action.pane.id, paneMaximized: undefined }), activeId: tab.id };
    }
    case "resizeSplit": {
      const tab = state.tabs.find((tab) => tab.id === action.tabId);
      // tmux lays out a tmux window's panes.
      if (!tab || tab.paneMaximized || tab.tmux) return state;
      const layout = resizePaneLayout(tab.layout, action);
      return layout === tab.layout ? state : replaceTab(state, { ...tab, layout });
    }
    case "resizePane": {
      const tab = activeTab(state);
      if (!tab || tab.paneMaximized || tab.tmux) return state;
      const layout = resizePaneInDirection(tab.layout, tab.activePaneId, action.direction);
      return layout === tab.layout ? state : replaceTab(state, { ...tab, layout });
    }
    case "focusPane": {
      const tab = tabOfPane(state, action.paneId);
      if (!tab) return state;
      const paneMaximized = tab.activePaneId === action.paneId ? tab.paneMaximized : undefined;
      return { ...replaceTab(state, { ...tab, activePaneId: action.paneId, paneMaximized }), activeId: tab.id };
    }
    case "cyclePane": {
      const tab = activeTab(state);
      if (!tab) return state;
      const panes = tabPanes(tab);
      const count = panes.length;
      const index = panes.findIndex((pane) => pane.id === tab.activePaneId);
      const next = panes[(index + action.step + count) % count]!;
      return replaceTab(state, { ...tab, activePaneId: next.id, paneMaximized: undefined });
    }
    case "focusPaneInDirection": {
      const tab = activeTab(state);
      const next = tab && paneInDirection(tab.layout, tab.activePaneId, action.direction, tab.focusHistory);
      if (!tab || !next) return state;
      return replaceTab(state, { ...tab, activePaneId: next.id, paneMaximized: undefined });
    }
    case "focusPaneNumber": {
      const tab = activeTab(state);
      const next = tab && tabPanes(tab)[action.index];
      if (!tab || !next || next.id === tab.activePaneId) return state;
      return replaceTab(state, { ...tab, activePaneId: next.id, paneMaximized: undefined });
    }
    case "toggleMaximizePane": {
      const tab = activeTab(state);
      if (tab?.layout.type !== "split") return state;
      return replaceTab(state, { ...tab, paneMaximized: tab.paneMaximized ? undefined : true });
    }
    case "swapPane": {
      const tab = activeTab(state);
      if (!tab || tab.tmux) return state;
      const focused = activePane(tab);
      const neighbor = paneNeighbors(tab.layout, focused.id)[action.direction];
      if (!neighbor) return state;
      const layout = mapLeaves(tab.layout, (leaf) => {
        if (leaf.pane.id === focused.id) return { type: "pane", pane: neighbor };
        if (leaf.pane.id === neighbor.id) return { type: "pane", pane: focused };
        return leaf;
      })!;
      return replaceTab(state, { ...tab, layout });
    }
    case "movePane": {
      const tab = tabOfPane(state, action.paneId);
      const panes = tab ? tabPanes(tab) : [];
      const moved = panes.find((pane) => pane.id === action.paneId);
      const target = panes.find((pane) => pane.id === action.targetPaneId);
      if (!tab || tab.tmux || !moved || !target || moved === target) return state;
      const layout = action.zone === "center"
        ? mapLeaves(tab.layout, (leaf) => {
          if (leaf.pane.id === moved.id) return { type: "pane", pane: target };
          if (leaf.pane.id === target.id) return { type: "pane", pane: moved };
          return leaf;
        })!
        : insertBeside(replaceLeaf(tab.layout, moved.id, () => undefined)!, target.id, { type: "pane", pane: moved }, action.zone);
      return replaceTab(state, { ...tab, layout, activePaneId: moved.id, paneMaximized: undefined });
    }
    case "moveTabToPane": {
      const source = state.tabs.find((tab) => tab.id === action.tabId);
      const tab = tabOfPane(state, action.targetPaneId);
      if (!source || !tab || source === tab || source.locked || source.tmux || tab.tmux) return state;
      const panes = [...tabPanes(tab), ...tabPanes(source)];
      if (panes.length > maxPanesPerTab || !panes.every(sharesTab)) return state;
      const layout = insertBeside(tab.layout, action.targetPaneId, source.layout, action.side);
      const merged = replaceTab(state, { ...tab, layout, activePaneId: source.activePaneId, paneMaximized: undefined });
      return { ...closeTabs(merged, source.id, "close", undefined, true), activeId: tab.id };
    }
    case "closePane": {
      const tab = tabOfPane(state, action.paneId);
      // A tmux pane closes when tmux closes it.
      if (!tab || tab.tmux) return state;
      const layout = replaceLeaf(tab.layout, action.paneId, () => undefined);
      if (!layout) return closeTabs(state, tab.id, "close");
      const index = tabPanes(tab).findIndex((pane) => pane.id === action.paneId);
      const panes = layoutPanes(layout);
      const activePaneId = tab.activePaneId !== action.paneId ? tab.activePaneId
        : mostRecent(tab.focusHistory, panes.map((pane) => pane.id)) ?? panes[Math.min(index, panes.length - 1)]!.id;
      return replaceTab(state, { ...tab, layout, activePaneId, paneMaximized: undefined });
    }
    case "retitle": {
      const title = action.title.trim() || undefined;
      return updatePane(state, action.paneId, (pane) => ({ ...pane, title }));
    }
    case "attachRemoteTerminal":
      return updatePane(state, action.paneId, (pane) => pane.kind === "remote-terminal"
        ? { ...pane, terminalId: action.id ?? undefined, savedHostTerminal: action.savedHost }
        : pane);
    case "durableTerminal": {
      const tab = tabOfPane(state, action.paneId);
      const pane = tab && tabPanes(tab).find((pane) => pane.id === action.paneId);
      if (pane?.kind !== "remote-terminal") return state;
      // Only a pane that showed a Durable Terminal shows it ended.
      const ended = action.durable === undefined && action.ended === true && (pane.durable !== undefined || pane.durableEnded)
        ? true : undefined;
      if (sameDurable(pane.durable, action.durable) && pane.durableEnded === ended) return state;
      return updatePane(state, action.paneId, (pane) => ({ ...pane, durable: action.durable, durableEnded: ended }));
    }
    case "showDockView":
      return updatePane(state, action.paneId, (pane) => pane.kind === "remote-terminal"
        ? { ...pane, dockView: action.view }
        : pane);
    case "localCwd":
      return updatePane(state, action.paneId, (pane) => pane.kind === "local-terminal" ? { ...pane, cwd: action.cwd } : pane);
    case "sftpLinked": {
      const pane = state.tabs.flatMap(tabPanes).find((pane) => pane.id === action.paneId);
      if (pane?.kind !== "sftp" || (pane.linked === true) === action.linked) return state;
      return updatePane(state, action.paneId, (pane) => {
        if (pane.kind !== "sftp") return pane;
        const next: typeof pane = { ...pane, linked: true };
        if (!action.linked) delete next.linked;
        return next;
      });
    }
    case "tmuxView": {
      const pane = state.tabs.flatMap(tabPanes).find((pane) => pane.id === action.paneId);
      if (pane?.kind !== "remote-terminal" || (pane.tmuxView === true) === action.active) return state;
      if (action.active) return updatePane(state, action.paneId, (pane) => ({ ...pane, tmuxView: true as const }));
      const kept = state.tabs.filter((tab) => tab.tmux?.view === action.paneId);
      const first = state.tabs.indexOf(kept[0]!);
      const after = first > 0 ? state.tabs[first - 1]!.id : null;
      return updatePane(state, action.paneId, (pane) => {
        const left = withoutTmux(pane, "tmuxView", "tmuxTabs");
        if (!action.resumable) return withoutTmux(left, "tmuxSession");
        return kept.length > 0 ? { ...left, tmuxTabs: { after, tabs: kept } } : left;
      });
    }
    case "tmuxSession":
      return updatePane(state, action.paneId, (pane) => {
        if (pane.kind !== "remote-terminal") return pane;
        return action.session ? { ...pane, tmuxSession: action.session } : withoutTmux(pane, "tmuxSession", "tmuxTabs");
      });
    case "tmuxWindows":
      return tmuxWindows(state, action);
    case "connectRestoredPane":
      return updatePane(state, action.paneId, (pane) => pane.restoreConnection === "manual"
        ? { ...pane, restoreConnection: undefined, status: "connecting" }
        : pane);
    case "status":
      return updatePane(state, action.paneId, (pane) => ({
        ...pane,
        status: action.status,
        connectionGeneration: pane.kind === "remote-terminal" && pane.status === "connected" && action.status !== "connected"
          ? (pane.connectionGeneration ?? 0) + 1 : pane.connectionGeneration,
        restoreConnection: action.status === "connecting" ? pane.restoreConnection : undefined,
        reconnecting: action.reconnecting,
      }));
    case "terminalEnded": {
      const tab = tabOfPane(state, action.paneId);
      const pane = tab && tabPanes(tab).find((pane) => pane.id === action.paneId);
      if (!tab || !pane || tab.locked || !closesWhenEnded(action.behavior, action.end, pane)) return state;
      return tabsReducer(state, { type: "closePane", paneId: action.paneId });
    }
  }
}

function sameDurable(a: DurableTerminalRef | undefined, b: DurableTerminalRef | undefined): boolean {
  return a?.id === b?.id && a?.from === b?.from && a?.check === b?.check;
}

/** A user exit is a shell that ended with an exit code while its Connection, if any, was still up. */
function closesWhenEnded(behavior: TerminalExitBehavior, end: TerminalEnd, pane: Pane): boolean {
  switch (behavior) {
    case "keep": return false;
    case "always": return true;
    case "userExit":
      return end.type === "exit" && end.code !== null && (pane.kind !== "remote-terminal" || pane.status === "connected");
  }
}

function duplicateTab(state: TabsState, { id, tabId, paneIds }: Extract<TabsAction, { type: "duplicateTab" }>): TabsState {
  const index = state.tabs.findIndex((tab) => tab.id === id);
  const source = state.tabs[index];
  if (!source || !canDuplicateTab(source) || state.tabs.some((tab) => tab.id === tabId)) return state;

  const panes = tabPanes(source);
  const usedIds = new Set(state.tabs.flatMap(tabPanes).map((pane) => pane.id));
  if (paneIds.length !== panes.length || new Set(paneIds).size !== paneIds.length || paneIds.some((id) => usedIds.has(id))) {
    return state;
  }

  const copies = new Map(panes.map((pane, index) => [
    pane.id,
    newPane(pane.kind === "remote-terminal" ? { kind: pane.kind, host: pane.host } : {
      kind: "local-terminal",
      ...(pane.kind === "local-terminal" && pane.shellId !== undefined ? { shellId: pane.shellId } : {}),
    }, paneIds[index]!),
  ]));
  const layout = mapLeaves(source.layout, (leaf) => ({ type: "pane", pane: copies.get(leaf.pane.id)! }))!;
  const copy: Tab = {
    id: tabId,
    layout,
    activePaneId: copies.get(activePane(source).id)!.id,
    customTitle: source.customTitle,
    color: source.color,
    notify: source.notify,
  };
  const tabs = [...state.tabs];
  tabs.splice(index + 1, 0, copy);
  return { ...state, tabs, activeId: tabId };
}

/** What each tab asks to be notified about, for the window's tab activity. */
export function tabNotifySettings(tabs: readonly Tab[]): Map<string, TabNotify> {
  return new Map(tabs.flatMap((tab) => tab.notify ? [[tab.id, tab.notify] as const] : []));
}

/** A tab whose notifications mean something: one with a Terminal in it. */
export function hasTerminal(tab: Tab): boolean {
  return tabPanes(tab).some((pane) => pane.kind === "local-terminal" || pane.kind === "remote-terminal");
}

/** What a Terminal pane is doing right now, as far as its screen and Shell integration tell. */
export interface TerminalActivity {
  /** Shell integration is available, so `commandRunning` can be trusted. */
  shellIntegration: boolean;
  commandRunning: boolean;
  /** A full-screen program has the alternate screen. */
  alternateScreen: boolean;
}

/**
 * A Terminal worth asking about before it closes: one running a command or a full-screen
 * program. A connected remote Terminal without Shell integration counts, since nothing tells
 * whether it is busy.
 */
function busyTerminal(pane: Pane, activity: TerminalActivity | undefined): boolean {
  if (pane.kind === "remote-terminal") {
    if (pane.status !== "connected") return false;
    return !activity?.shellIntegration || activity.commandRunning || activity.alternateScreen;
  }
  if (pane.kind !== "local-terminal") return false;
  return activity !== undefined && (activity.alternateScreen || (activity.shellIntegration && activity.commandRunning));
}

/** The panes a close would remove, previewing the same close including its locked-tab guards. */
function panesClosing(state: TabsState, action: CloseAction): Pane[] {
  const next = tabsReducer(state, action);
  if (next === state) return [];
  const remaining = new Set(next.tabs.flatMap(tabPanes).map((pane) => pane.id));
  return state.tabs.flatMap(tabPanes).filter((pane) => !remaining.has(pane.id));
}

/**
 * Busy Terminals the close would end. Durable Terminals are left out: closing one asks whether
 * to keep it running or end it (`durableTerminalsClosing`).
 */
export function countTerminalsClosing(
  state: TabsState,
  action: CloseAction,
  activity: (paneId: string) => TerminalActivity | undefined,
): number {
  const busy = panesClosing(state, action)
    .filter((pane) => !(pane.kind === "remote-terminal" && pane.durable) && busyTerminal(pane, activity(pane.id)))
    .length;
  return busy + tmuxPanesClosing(state, action).length;
}

/** The tmux panes tmux would close for `action` (whatever runs in them ends). */
function tmuxPanesClosing(state: TabsState, action: CloseAction): Pane[] {
  if (action.type === "closePane") {
    const tab = tabOfPane(state, action.paneId);
    return tab?.tmux ? tabPanes(tab).filter(({ id }) => id === action.paneId) : [];
  }
  const tab = action.type === "close" ? state.tabs.find(({ id }) => id === action.id) : undefined;
  return tab?.tmux && !tab.locked ? tabPanes(tab) : [];
}

/** The panes showing a Durable Terminal that the close would remove. */
export function durableTerminalsClosing(state: TabsState, action: CloseAction): Extract<Pane, { kind: "remote-terminal" }>[] {
  return panesClosing(state, action).filter((pane): pane is Extract<Pane, { kind: "remote-terminal" }> =>
    pane.kind === "remote-terminal" && pane.durable !== undefined);
}

function closeTabs(
  state: TabsState,
  id: string,
  mode: "close" | "closeOthers" | "closeRight",
  after?: readonly string[],
  moving = false,
): TabsState {
  const index = state.tabs.findIndex((tab) => tab.id === id);
  if (index === -1) return state;
  const displayedAfter = after && new Set(after);
  const target = state.tabs[index]!;
  // Closing others from a tmux window's tab keeps its tmux view's Terminal.
  const keptView = mode === "closeOthers" ? target.tmux?.view : undefined;
  const tabs = state.tabs.filter((tab, at) => {
    if (tab.locked && !moving) return true;
    // A tmux window's tab closes with its tmux view (`withoutStrayTmuxTabs`), not by itself.
    if (tab.tmux) return true;
    if (keptView !== undefined && tabPanes(tab).some((pane) => pane.id === keptView)) return true;
    if (mode === "closeOthers") return at === index;
    if (mode === "closeRight") return displayedAfter ? !displayedAfter.has(tab.id) : at <= index;
    return at !== index;
  });
  if (tabs.length === state.tabs.length) return state;
  if (state.activeId === null || tabs.some((tab) => tab.id === state.activeId)) return { ...state, tabs };
  const next = mode === "close"
    ? mostRecent(state.tabHistory, tabs.map((tab) => tab.id)) ?? tabs[Math.min(index, tabs.length - 1)]?.id
    : id;
  return { ...state, tabs, activeId: next ?? null };
}

/** The first of `history` still among `open`. */
function mostRecent(history: readonly string[] | undefined, open: readonly string[]): string | undefined {
  return history?.find((id) => open.includes(id));
}

/**
 * Puts the tab (and in each tab the pane) that lost focus first in its history, and drops what
 * closed. Unchanged histories keep their identity; an empty one is left out.
 */
function recordFocus(previous: TabsState, next: TabsState): TabsState {
  if (previous === next) return next;
  const before = new Map(previous.tabs.map((tab) => [tab.id, tab]));
  let changed = false;
  const tabs = next.tabs.map((tab) => {
    const old = before.get(tab.id);
    if (!old || (old.activePaneId === tab.activePaneId && old.layout === tab.layout)) return tab;
    const focusHistory = nextHistory(tab.focusHistory, old.activePaneId, tab.activePaneId, tabPanes(tab).map((pane) => pane.id));
    if (focusHistory === tab.focusHistory) return tab;
    changed = true;
    return { ...tab, focusHistory };
  });
  const tabsChanged = previous.tabs.length !== next.tabs.length || previous.activeId !== next.activeId;
  const tabHistory = tabsChanged
    ? nextHistory(next.tabHistory, previous.activeId, next.activeId, next.tabs.map((tab) => tab.id))
    : next.tabHistory;
  if (!changed && tabHistory === next.tabHistory) return next;
  return { ...next, tabs: changed ? tabs : next.tabs, tabHistory };
}

function nextHistory(
  history: readonly string[] | undefined,
  left: string | null,
  current: string | null,
  open: readonly string[],
): readonly string[] | undefined {
  const candidates = left !== null && left !== current ? [left, ...(history ?? [])] : history ?? [];
  const kept = candidates.filter((id, at) => id !== current && open.includes(id) && candidates.indexOf(id) === at);
  if (kept.length === 0) return undefined;
  return history && kept.length === history.length && kept.every((id, at) => id === history[at]) ? history : kept;
}

export function tabOfPane(state: TabsState, paneId: string): Tab | undefined {
  return state.tabs.find((tab) => tabPanes(tab).some((pane) => pane.id === paneId));
}

function replaceTab(state: TabsState, next: Tab): TabsState {
  return { ...state, tabs: state.tabs.map((tab) => (tab.id === next.id ? next : tab)) };
}

function updateTab(state: TabsState, id: string, changes: Partial<Tab>): TabsState {
  const tab = state.tabs.find((tab) => tab.id === id);
  return tab ? replaceTab(state, { ...tab, ...changes }) : state;
}

/** `pane` without these tmux view fields. */
function withoutTmux(pane: Pane, ...keys: ("tmuxView" | "tmuxSession" | "tmuxTabs")[]): Pane {
  const next = { ...pane };
  for (const key of keys) delete next[key];
  return next;
}

function updatePane(state: TabsState, paneId: string, update: (pane: Pane) => Pane): TabsState {
  const tab = tabOfPane(state, paneId);
  if (!tab) return state;
  return replaceTab(state, {
    ...tab,
    layout: replaceLeaf(tab.layout, paneId, (pane) => ({ type: "pane", pane: update(pane) }))!,
  });
}

function replaceLeaf(layout: PaneLayout, paneId: string, replace: (pane: Pane) => PaneLayout | undefined): PaneLayout | undefined {
  return mapLeaves(layout, (leaf) => leaf.pane.id === paneId ? replace(leaf.pane) : leaf);
}

/**
 * Puts `node` on `side` of the pane `targetId`. Beside a pane already in a row (or column) running
 * that way, it joins the row and takes half the target's share; otherwise the target splits in two.
 */
function insertBeside(layout: PaneLayout, targetId: string, node: PaneLayout, side: PaneDirection): PaneLayout {
  const orientation: SplitOrientation = side === "left" || side === "right" ? "horizontal" : "vertical";
  const first = side === "left" || side === "up";
  const isTarget = (child: PaneLayout) => child.type === "pane" && child.pane.id === targetId;
  if (layout.type === "pane") {
    if (!isTarget(layout)) return layout;
    const children = [{ ratio: 0.5, layout: node }, { ratio: 0.5, layout }];
    return { type: "split", orientation, children: first ? children : children.reverse() };
  }
  const at = layout.children.findIndex((child) => isTarget(child.layout));
  if (at !== -1 && layout.orientation === orientation) {
    const target = layout.children[at]!;
    const halves = [{ ratio: target.ratio / 2, layout: node }, { ...target, ratio: target.ratio / 2 }];
    const children = [...layout.children];
    children.splice(at, 1, ...(first ? halves : halves.reverse()));
    return { ...layout, children };
  }
  const children = layout.children.map((child) => {
    const next = insertBeside(child.layout, targetId, node, side);
    return next === child.layout ? child : { ...child, layout: next };
  });
  return children.every((child, index) => child === layout.children[index]) ? layout : { ...layout, children };
}

/** A moved tab receives fresh renderer attachments and dock choices in its destination Window. */
export function movedTabLayout(layout: PaneLayout): PaneLayout {
  return mapLeaves(layout, (leaf) => leaf.pane.kind === "remote-terminal"
    ? { ...leaf, pane: { ...leaf.pane, terminalId: undefined, connectionGeneration: undefined, dockView: undefined } }
    : leaf)!;
}

function mapLeaves(
  layout: PaneLayout,
  replace: (leaf: Extract<PaneLayout, { type: "pane" }>) => PaneLayout | undefined,
): PaneLayout | undefined {
  if (layout.type === "pane") return replace(layout);
  const children = layout.children.flatMap((child) => {
    const next = mapLeaves(child.layout, replace);
    if (next === undefined) return [];
    return [next === child.layout ? child : { ...child, layout: next }];
  });
  if (children.length === 0) return undefined;
  if (children.length === 1) return children[0]!.layout;
  if (children.length < layout.children.length) {
    const total = children.reduce((sum, child) => sum + child.ratio, 0);
    return { ...layout, children: children.map((child) => ({ ...child, ratio: child.ratio / total })) };
  }
  return children.every((child, index) => child === layout.children[index]) ? layout : { ...layout, children };
}
