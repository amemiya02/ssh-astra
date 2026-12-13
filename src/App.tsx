import { isTauri } from "@tauri-apps/api/core";
import { Server } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { connectionsStore, useConnections } from "@/features/connect/connectionsStore";
import { hostConnections } from "@/features/connect/hostConnection";
import { AgentReviewDialog } from "@/features/agent/AgentReviewDialog";
import { LaunchRequests } from "@/features/connect/LaunchRequests";
import { CommandDialog, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { forgetDirectoriesOfDeletedHosts } from "@/features/files/recent-directories";
import { forgetIgnoredPortsOfDeletedHosts } from "@/features/forwards/listeningPortMarks";
import { FilePanelContent, type FilePanelPane } from "@/features/files/FilePanelContent";
import { terminalCwds } from "@/features/files/terminalCwds";
import { useRetainRemoteFilePanels } from "@/features/files/use-retain-remote-file-panels";
import { fileBrowsers } from "@/features/files/fileBrowsers";
import { forwardsStore, runningForwards, useForwards, waitingForwards } from "@/features/forwards/forwardsStore";
import { activeConnections, forwardStatusText, runningRules } from "@/features/forwards/status";
import { ForwardsSidebar } from "@/features/forwards/ForwardsSidebar";
import { ForwardPrompts } from "@/features/forwards/ForwardPrompts";
import { HomeView } from "@/features/home/HomeView";
import { rememberHostOpened, useRecordHostConnections } from "@/features/hosts/host-history";
import { OpenSshStartupOffer } from "@/features/hosts/openSshSync";
import { hostsStore, useHosts } from "@/features/hosts/hostsStore";
import { updateSetting } from "@/features/updates/update-settings";
import { UpdateBanner } from "@/features/updates/UpdateBanner";
import { UpdateDialogHost } from "@/features/updates/UpdateDialog";
import { UpdateNotice } from "@/features/updates/UpdateNotice";
import { checkOnStartup, hasActionableUpdate, updatesStore, useUpdates } from "@/features/updates/updatesStore";
import { HostsPanel } from "@/features/hosts/HostsPanel";
import { useHostsController } from "@/features/hosts/useHostsController";
import { CommandPalette, type PaletteTab } from "@/features/palette/CommandPalette";
import { openHostPanes } from "@/features/palette/open-hosts";
import { usePaletteActions, type PaletteAction } from "@/features/palette/palette-actions";
import { BackupDialogs, BackupPaletteActions } from "@/features/backup/BackupDialogs";
import { SyncDialogs, SyncPaletteActions } from "@/features/sync/SyncDialogs";
import { syncStore } from "@/features/sync/sync-store";
import { DiagnosticsPaletteActions } from "@/features/settings/diagnostics-section";
import { AppShell } from "@/features/shell/AppShell";
import { toggleFocusMode } from "@/features/shell/use-shell-layout";
import { TerminalDock } from "@/features/resources/TerminalDock";
import type { ResourceHistories } from "@/features/resources/resource-history";
import { SnippetsSidebar } from "@/features/snippets/SnippetsSidebar";
import { browseModes, useBrowseMode } from "@/features/terminal/browse-mode";
import { useTerminalSize } from "@/features/terminal/terminal-sizes";
import { terminalSetting, zoomTerminalFont } from "@/features/terminal/terminal-prefs";
import { useTerminalPrefs } from "@/features/terminal/terminal-prefs-context";
import { terminalOutputKinds, terminalOutputs } from "@/features/terminal/terminal-outputs";
import { broadcastGroupOf, createBroadcast, leftBroadcast, type BroadcastGroup, type BroadcastScope } from "@/features/workspace/broadcast";
import { NewBroadcastGroupDialog } from "@/features/workspace/BroadcastGroups";
import { requestNewBroadcastGroup } from "@/features/workspace/broadcast-group-requests";
import { interruptionCounts } from "@/features/workspace/interruption-counts";
import { MacosMenu } from "@/features/workspace/MacosMenu";
import { paneNeighbors, resizePaneInDirection } from "@/features/workspace/pane-layout";
import { privacyModeSetting, privateTarget, togglePrivacyMode, workspaceHostName } from "@/features/workspace/privacy-mode";
import { QuitConfirmation } from "@/features/workspace/QuitConfirmation";
import { QueueQuitDialog } from "@/features/transfers/QueueQuitDialog";
import { useResolvedShortcuts } from "@/features/workspace/shortcut-settings";
import { currentPlatform, paneFocusShortcuts, paneResizeShortcuts, paneSwapShortcuts, shortcutLabel, type WorkspaceCommand } from "@/features/workspace/shortcuts";
import { TabPanels } from "@/features/workspace/TabPanels";
import { ConflictDialog } from "@/features/transfers/ConflictDialog";
import { FileCompareDialog } from "@/features/files/FileCompareDialog";
import { TriggerSendDialog } from "@/features/terminal/TriggerSendDialog";
import { TimedSendDialog, type TimedSendCandidate } from "@/features/terminal/TimedSendDialog";
import { requestTimedSend, timedSendRequests, useTakesInput } from "@/features/terminal/timed-send-runs";
import { showToast } from "@/features/toasts/toastStore";
import { transferSummary, transfersStore, useTransfers } from "@/features/transfers/transfersStore";
import { CloseDurableDialog } from "@/features/workspace/CloseDurableDialog";
import { CloseTerminalsDialog } from "@/features/workspace/CloseTerminalsDialog";
import { durableClose } from "@/features/terminal/durable-close";
import { savedScreens } from "@/features/terminal/screen-history";
import { TabStrip } from "@/features/workspace/TabStrip";
import { createTabActivity } from "@/features/workspace/tab-activity";
import {
  adoptIncomingTabMove,
  dragOutRefusalNow,
  incomingTabMoveFailed,
  moveTabIntoWindow,
  moveTabToNewWindow,
  movingSourcePane,
  tmuxViewIn,
  type DragOutRefusal,
} from "@/features/workspace/tab-window-move";
import { WorkspaceDragContext } from "@/features/workspace/WorkspaceDragContext";
import {
  activePane,
  activeTab,
  canSplit,
  connectedHosts,
  countTerminalsClosing,
  durableTerminalsClosing,
  newPane,
  nextQueuedOrder,
  queueShownTab,
  reconnectingHosts,
  remoteTerminalPaneIds,
  tabNotifySettings,
  tabId as tabButtonId,
  tabPanes,
  tabTitle,
  type CloseAction,
  type ConnectionStatus,
  type PaneKind,
  type ReconnectProgress,
  type SplitOrientation,
  type Tab,
  type TabsState,
} from "@/features/workspace/tabs";
import { useTray } from "@/features/workspace/use-tray";
import { closedTabPaneIds, workspaceReducer, type WorkspaceAction, type WorkspaceState } from "@/features/workspace/closed-tabs";
import { tmuxViews } from "@/features/tmux/tmux-view";
import { tmuxRequestFor } from "@/features/tmux/tmux-workspace";
import { useNotificationTabs } from "@/features/notifications/use-notification-tabs";
import { ShortcutCaptureContext, useWorkspaceShortcuts } from "@/features/workspace/use-workspace-shortcuts";
import { serializeWorkspaceLayout, workspaceLayoutSetting } from "@/features/workspace/workspace-layout";
import { workspaceSetting } from "@/features/workspace/workspace-prefs";
import { paneTitleLive } from "@/features/workspace/title-template";
import { paneStatus, terminalActivity } from "@/features/workspace/use-pane-statuses";
import { createTemporaryHost, forgetTemporaryHost, isTemporaryHost, type Host, type HostId, type QuickConnectTarget } from "@/lib/ipc/hosts";
import type { SshLinkTarget } from "@/lib/ipc/launches";
import { readCommandError, refusal } from "@/lib/ipc/connect";
import { endDurableTerminal } from "@/lib/ipc/durable";
import { newWindow, onTabMovesIn, tabDropTarget, type TabDrop } from "@/lib/ipc/windows";
import { getSetting, setSetting, useSetting } from "@/lib/storage";

const platform = currentPlatform();
const localTerminal: PaneKind = { kind: "local-terminal" };
/** Updates come from the installed app's updater: not in a plain browser, nor in the E2E build. */
const updatable = isTauri() && import.meta.env.VITE_E2E !== "1";

function terminalPaneIds(tabs: readonly Tab[]): ReadonlySet<string> {
  return new Set(tabs.flatMap(tabPanes)
    .filter((pane) => pane.kind === "local-terminal" || pane.kind === "remote-terminal")
    .map((pane) => pane.id));
}

/**
 * Composes one Window. Each slot of `AppShell` is owned by a feature:
 * Host list (features/hosts), tabs and splits (features/workspace), File panel (features/files).
 */
export function App({ initialTabs, initialBroadcastGroups, startupTabsAcrossWindows, incomingMove }: {
  initialTabs: TabsState;
  /** The Window's saved Broadcast groups, holding only panes of `initialTabs`. */
  initialBroadcastGroups?: readonly BroadcastGroup[];
  startupTabsAcrossWindows?: readonly TabsState[] | null;
  incomingMove?: Promise<void>;
}) {
  const { t } = useTranslation();
  const shortcuts = useResolvedShortcuts(platform);
  const [privacyMode] = useSetting(privacyModeSetting);
  const { prefs: { titleSource, titleTemplate } } = useTerminalPrefs();
  // Privacy mode keeps no closed tabs to reopen.
  // A tab moved here is shown at once: panes waiting for their tab to be shown start connecting.
  const [state, applyWorkspace] = useReducer(workspaceReducer, initialTabs, (initial): WorkspaceState => {
    const tabs = queueShownTab(initial);
    return getSetting(privacyModeSetting) ? { ...tabs, closedTabsOff: true } : tabs;
  });
  // tmux lays out its windows' tabs: what the user does to one is asked of tmux too (`tmuxRequestFor`).
  const stateRef = useRef(state);
  useLayoutEffect(() => {
    stateRef.current = state;
  });
  const dispatch = useCallback((action: WorkspaceAction) => {
    const request = action.type === "reopenClosedTab" || action.type === "keepClosedTabs"
      ? undefined
      : tmuxRequestFor(stateRef.current, action);
    if (request) {
      void tmuxViews.get(request.view)?.run(request.actions).then((refused) => {
        if (refused !== undefined) showToast((t) => t("terminal.tmuxView.refused", { message: refused }), "error");
      }, () => undefined);
    }
    applyWorkspace(action);
  }, []);
  const { tabs, activeId } = state;
  useEffect(() => dispatch({ type: "keepClosedTabs", keep: !privacyMode }), [dispatch, privacyMode]);
  const [resourceHistories] = useState<ResourceHistories>(() => new Map());
  const [moving, setMoving] = useState(incomingMove !== undefined);
  // A Terminal pane that closes takes its saved screen with it, once its tab can no longer be reopened.
  const movedAway = useRef(new Set<string>());
  const keptScreens = useRef<ReadonlySet<string>>(terminalPaneIds(initialTabs.tabs));
  const closedTabs = state.closedTabs;
  useEffect(() => {
    const kept = new Set([...terminalPaneIds(tabs), ...closedTabPaneIds(closedTabs)]);
    const closed = [...keptScreens.current].filter((id) => !kept.has(id) && !movedAway.current.delete(id));
    keptScreens.current = kept;
    if (closed.length > 0) void savedScreens.forget(closed).catch(() => undefined);
  }, [closedTabs, tabs]);
  /** Moves this Window takes part in: a tab leaving, or one arriving (also at startup). */
  const moveInProgress = useRef(incomingMove !== undefined ? 1 : 0);
  const beginMove = useCallback(() => {
    moveInProgress.current += 1;
    flushSync(() => setMoving(true));
  }, []);
  const endMove = useCallback(() => {
    moveInProgress.current -= 1;
    if (moveInProgress.current === 0) setMoving(false);
  }, []);
  const startupMoveEnded = useRef(false);
  useEffect(() => {
    void incomingMove?.then(() => {
      if (startupMoveEnded.current) return;
      startupMoveEnded.current = true;
      endMove();
    });
  }, [endMove, incomingMove]);
  // Another Window drops a tab here: it joins at the end, and leaves again if the move fails.
  useEffect(() => onTabMovesIn(() => {
    void adoptIncomingTabMove().then(async (adoption) => {
      if (!adoption) return;
      beginMove();
      dispatch({ type: "adoptMovedTab", tab: adoption.tab });
      if (!await adoption.settled) {
        // Its panes go on in the Window it came from, with their saved screens.
        for (const pane of tabPanes(adoption.tab)) movedAway.current.add(pane.id);
        flushSync(() => dispatch({ type: "removeMovedTab", id: adoption.tab.id }));
        adoption.release();
      }
      endMove();
    });
  }, incomingTabMoveFailed), [beginMove, dispatch, endMove]);

  const refuseMove = (reason: DragOutRefusal) => showToast((t) => t(`tabs.moveRefused.${reason}`));

  /** Moves `tab` into the open Window `into`, or to a new one (under the pointer after a `drop`). */
  const moveToWindow = async (tab: Tab, to: { into?: string; drop?: TabDrop } = {}) => {
    if (moveInProgress.current > 0) return;
    if (tmuxViewIn(tab)) {
      refuseMove("tmuxView");
      return;
    }
    beginMove();
    try {
      if (to.into !== undefined) await moveTabIntoWindow(tab, to.into);
      else await moveTabToNewWindow(tab, to.drop);
      // Its panes go on in the other Window, with their saved screens.
      for (const pane of tabPanes(tab)) movedAway.current.add(pane.id);
      dispatch({ type: "removeMovedTab", id: tab.id });
    } catch {
      showToast((t) => t(to.into !== undefined ? "tabs.moveIntoWindowFailed" : "tabs.moveToNewWindowFailed"), "error");
    } finally {
      endMove();
    }
  };

  /** A tab released outside the Window: into the Window under the pointer, or a new one on the desktop. */
  const dragTabOut = async (id: string, drop: TabDrop) => {
    const tab = tabs.find((tab) => tab.id === id);
    if (!tab || moveInProgress.current > 0) return;
    const onlyTab = tabs.length === 1;
    const refused = dragOutRefusalNow(tab, "window", onlyTab);
    if (refused) {
      refuseMove(refused);
      return;
    }
    const target = await tabDropTarget(drop.x, drop.y).catch(() => ({ type: "desktop" } as const));
    if (target.type === "inside") return;
    if (target.type === "window") {
      await moveToWindow(tab, { into: target.label });
      return;
    }
    const alone = dragOutRefusalNow(tab, "newWindow", onlyTab);
    if (alone) refuseMove(alone);
    else await moveToWindow(tab, { drop });
  };
  const [pendingClose, setPendingClose] = useState<{
    action: CloseAction;
    count: number;
    /** Panes showing Durable Terminals: the close asks whether to keep them running. */
    durable?: ReturnType<typeof durableTerminalsClosing>;
  } | null>(null);

  function requestClose(action: CloseAction) {
    if (pendingClose || moveInProgress.current > 0) return;
    const durable = durableTerminalsClosing(state, action);
    // Keep running or End is a choice, not a confirmation: asked even with confirmations off.
    if (durable.length > 0) {
      setPendingClose({ action, count: countTerminalsClosing(state, action, terminalActivity), durable });
      return;
    }
    const count = getSetting(workspaceSetting).confirmClose ? countTerminalsClosing(state, action, terminalActivity) : 0;
    if (count > 0) setPendingClose({ action, count });
    else dispatch(action);
  }

  function closeDurable(end: boolean) {
    if (!pendingClose?.durable) return;
    if (end) {
      durableClose.end(pendingClose.durable.map((pane) => pane.id));
      // A Terminal whose Connection is away cannot end its shell itself: end it on the Host.
      const statuses = new Map(state.tabs.flatMap(tabPanes).map((pane) => [pane.id, pane.status]));
      for (const pane of pendingClose.durable.filter((pane) => statuses.get(pane.id) !== "connected")) {
        const name = pane.host.name;
        endDurableTerminal(pane.host.id, pane.durable!.id, (prompt) => Promise.resolve(refusal(prompt))).catch((e: unknown) => {
          const { message } = readCommandError(e);
          showToast((t) => t("tabs.durableEndFailed", { host: name, message }), "error");
        });
      }
    }
    dispatch(end ? { ...pendingClose.action, endDurable: true } : pendingClose.action);
    setPendingClose(null);
  }

  const canReopenTab = closedTabs !== undefined && closedTabs.length > 0;
  const reopenClosedTab = useCallback(() => {
    const [next] = closedTabs ?? [];
    if (!next) return;
    // Reopening is restoring: its panes show the screens they had.
    savedScreens.expect(closedTabPaneIds([next]));
    dispatch({ type: "reopenClosedTab", hosts: hostsStore.getState().tree.hosts, mode: getSetting(workspaceSetting).restoreTabs });
  }, [closedTabs, dispatch]);

  const focused = activeTab(state);
  const canSplitFocused = focused !== undefined && canSplit(focused);
  const focusedLayout = focused?.layout;
  const focusedPaneId = focused?.activePaneId;
  const paneMaximized = focused?.paneMaximized;
  const focusedPane = focused && activePane(focused);
  const focusedBrowsing = useBrowseMode(focusedPane?.id);
  const focusedTerminalSize = useTerminalSize(
    focusedPane?.kind === "local-terminal" || focusedPane?.kind === "remote-terminal" ? focusedPane.id : undefined,
  );
  const focusedOutput = useStore(terminalOutputs.store, (snapshot) => focusedPaneId ? snapshot.get(focusedPaneId) : undefined);
  const hasFocusedTerminal = focusedPane?.kind === "local-terminal" || focusedPane?.kind === "remote-terminal";
  const [broadcast] = useState(() => createBroadcast(initialBroadcastGroups));
  const [tabActivity] = useState(createTabActivity);
  useEffect(() => tabActivity.listen(), [tabActivity]);
  const broadcastMode = useStore(broadcast.store, (snapshot) => snapshot.mode);
  const broadcastPaused = useStore(broadcast.store, (snapshot) =>
    snapshot.paused === null ? undefined : "byUser" in snapshot.paused ? "user" as const : "prompt" as const);
  const broadcastGroups = useStore(broadcast.store, (snapshot) => snapshot.groups);
  const focusedGroup = focusedPaneId === undefined ? undefined : broadcastGroupOf({ groups: broadcastGroups }, focusedPaneId);
  const broadcastGroupName = broadcastMode?.scope === "group"
    ? broadcastGroups.find((group) => group.id === broadcastMode.groupId)?.name
    : undefined;
  const focusedLeftBroadcast = useStore(broadcast.store, (snapshot) =>
    focusedPaneId !== undefined && leftBroadcast(snapshot, focusedPaneId));
  useEffect(() => {
    if (broadcastPaused === "prompt") showToast((t) => t("broadcast.pausedToast"));
  }, [broadcastPaused]);
  useLayoutEffect(() => {
    const tabIds = tabs.map((tab) => tab.id);
    tabActivity.updateWorkspace(activeId, tabIds, tabNotifySettings(tabs));
    broadcast.updateWorkspace(
      moving ? undefined : focusedPaneId,
      tabIds,
      moving ? [] : tabs.flatMap((tab) => tabPanes(tab).map((pane) => pane.id)),
    );
    // A Terminal dragged into another tab (a tab dropped onto a pane) broadcasts with that tab.
    broadcast.followTabs(new Map(tabs.flatMap((tab) => tabPanes(tab).map((pane) => [pane.id, tab.id] as const))));
    // Closed Terminals, and those of a tab moved to another Window, leave their groups.
    broadcast.keepGroupMembers(tabs.flatMap((tab) => tabPanes(tab).map((pane) => pane.id)));
  }, [activeId, broadcast, focusedPaneId, moving, tabActivity, tabs]);

  const toggleBroadcast = useCallback((scope: BroadcastScope) => {
    if (activeId !== null && hasFocusedTerminal) broadcast.toggle(scope, activeId);
    else if (broadcastMode?.scope === scope) broadcast.stop();
  }, [activeId, broadcast, broadcastMode, hasFocusedTerminal]);

  usePaletteActions(useMemo((): PaletteAction[] => [
    ...(hasFocusedTerminal && !(broadcastMode?.scope === "tab" && broadcastMode.tabId === activeId) ? [{
      id: "broadcast.tab",
      title: t("broadcast.toTab"),
      shortcut: shortcutLabel("broadcastTab", shortcuts),
      run: () => toggleBroadcast("tab"),
    }] : []),
    ...(hasFocusedTerminal && broadcastMode?.scope !== "window" ? [{
      id: "broadcast.window",
      title: t("broadcast.toWindow"),
      shortcut: shortcutLabel("broadcastWindow", shortcuts),
      run: () => toggleBroadcast("window"),
    }] : []),
    ...(broadcastMode ? [{
      id: "broadcast.off",
      title: t("broadcast.turnOff"),
      run: broadcast.stop,
    }] : []),
    ...(focusedGroup && hasFocusedTerminal && !(broadcastMode?.scope === "group" && broadcastMode.groupId === focusedGroup.id) ? [{
      id: "broadcast.group",
      title: t("broadcast.toGroup", { name: focusedGroup.name }),
      run: () => broadcast.toggleGroup(focusedGroup.id),
    }] : []),
    ...(broadcastMode && !broadcastPaused ? [{
      id: "broadcast.pause",
      title: t("broadcast.pause"),
      run: broadcast.pause,
    }] : []),
    ...(hasFocusedTerminal && focusedPaneId !== undefined ? [
      {
        id: "broadcast.newGroup",
        title: t("broadcast.groups.newAction"),
        run: () => requestNewBroadcastGroup(focusedPaneId),
      },
      ...broadcastGroups.filter((group) => group !== focusedGroup).map((group) => ({
        id: `broadcast.join.${group.id}`,
        title: t("broadcast.groups.join", { name: group.name }),
        run: () => broadcast.joinGroup(focusedPaneId, group.id),
      })),
      ...(focusedGroup ? [{
        id: "broadcast.leave",
        title: t("broadcast.groups.leave", { name: focusedGroup.name }),
        run: () => broadcast.joinGroup(focusedPaneId, null),
      }] : []),
    ] : []),
    ...(broadcastPaused ? [{
      id: "broadcast.resume",
      title: t("broadcast.resume"),
      run: broadcast.resume,
    }] : []),
    ...(focusedLeftBroadcast && focusedPaneId !== undefined ? [{
      id: "broadcast.rejoin",
      title: t("broadcast.rejoin"),
      run: () => broadcast.rejoin(focusedPaneId),
    }] : []),
  ], [activeId, broadcast, broadcastGroups, broadcastMode, broadcastPaused, focusedGroup, focusedLeftBroadcast, focusedPaneId, hasFocusedTerminal, shortcuts, t, toggleBroadcast]));
  const lastLayout = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (moving) return;
    const layout = serializeWorkspaceLayout(state, broadcastGroups);
    const snapshot = JSON.stringify(layout);
    if ((incomingMove || lastLayout.current !== undefined) && lastLayout.current !== snapshot) {
      setSetting(workspaceLayoutSetting, layout);
    }
    lastLayout.current = snapshot;
  }, [broadcastGroups, incomingMove, moving, state]);

  const openTab = useCallback(
    (kind: PaneKind, startupOrder?: number) => {
      const pane = newPane(kind);
      if (startupOrder !== undefined) pane.restoreConnection = { order: startupOrder };
      const tabId = crypto.randomUUID();
      dispatch({ type: "open", tabId, pane });
      return tabId;
    },
    [dispatch],
  );
  const openLocalTerminal = useCallback(() => openTab(localTerminal), [openTab]);
  const openRemoteTerminal = useCallback(
    (host: Host, startupOrder?: number, expectedTarget?: SshLinkTarget) => {
      if (!isTemporaryHost(host)) rememberHostOpened(host.id);
      return openTab({ kind: "remote-terminal", host, expectedTarget }, startupOrder);
    },
    [openTab],
  );
  useTray(openRemoteTerminal);
  useNotificationTabs((id) => dispatch({ type: "activate", id }));
  const openSelectedHosts = (hosts: readonly Host[]) => {
    // Queue these like restored Terminals so each Host can show its prompts in turn.
    let order = nextQueuedOrder(tabs);
    let firstTabId: string | undefined;
    for (const host of hosts) {
      const tabId = openRemoteTerminal(host, order++);
      firstTabId ??= tabId;
    }
    if (firstTabId) dispatch({ type: "activate", id: firstTabId });
  };
  const startupHostsOpened = useRef(false);
  useEffect(() => {
    if (startupHostsOpened.current || startupTabsAcrossWindows === null) return;
    startupHostsOpened.current = true;
    // main loads the Host list and restores the workspace before mounting App.
    const { status, tree } = hostsStore.getState();
    if (status !== "ready") return;
    const opened = new Set<HostId>();
    let order = nextQueuedOrder(initialTabs.tabs);
    for (const workspace of startupTabsAcrossWindows ?? [initialTabs]) {
      for (const pane of workspace.tabs.flatMap(tabPanes)) {
        if ("host" in pane) opened.add(pane.host.id);
      }
    }
    for (const host of tree.hosts) {
      if (!host.openOnStartup || opened.has(host.id) || isTemporaryHost(host)) continue;
      openRemoteTerminal(host, order++);
      opened.add(host.id);
    }
  }, [initialTabs, openRemoteTerminal, startupTabsAcrossWindows]);
  const [quickConnectFailed, setQuickConnectFailed] = useState(false);
  const openQuickConnect = useCallback(async (target: QuickConnectTarget, approved?: SshLinkTarget) => {
    setQuickConnectFailed(false);
    try {
      openRemoteTerminal(await createTemporaryHost(target), undefined, approved);
    } catch {
      setQuickConnectFailed(true);
    }
  }, [openRemoteTerminal]);
  const openSftp = useCallback((host: Host) => {
    if (!isTemporaryHost(host)) rememberHostOpened(host.id);
    openTab({ kind: "sftp", host });
  }, [openTab]);
  const [sftpPickerOpen, setSftpPickerOpen] = useState(false);
  const pickSftpHost = useCallback(() => setSftpPickerOpen(true), []);
  const openHome = useCallback(() => openTab({ kind: "home" }), [openTab]);
  const openSettings = useCallback(() => openTab({ kind: "settings" }), [openTab]);
  const openTransfers = useCallback(() => openTab({ kind: "transfers" }), [openTab]);
  const openForwards = useCallback((host: Host) => openTab({ kind: "port-forwards", host }), [openTab]);
  const updateStatus = useUpdates((s) => s.status);
  const actionableUpdate = hasActionableUpdate(updateStatus) ? updateStatus : null;
  // Port forward states, transfers and the sync status are pushed by the backend for the app's lifetime.
  useEffect(() => {
    void forwardsStore.getState().watch();
    void transfersStore.getState().watch();
    if (isTauri()) void syncStore.getState().watch().catch(() => {});
  }, []);
  // A newer release is offered in the status bar; finding none (or failing) says nothing.
  useEffect(() => {
    if (updatable && startupTabsAcrossWindows !== null) return checkOnStartup(updatesStore, () => getSetting(updateSetting));
  }, [startupTabsAcrossWindows]);
  const retitle = useCallback((paneId: string, title: string) => dispatch({ type: "retitle", paneId, title }), [dispatch]);
  const setStatus = useCallback(
    (paneId: string, status: ConnectionStatus, reconnecting?: ReconnectProgress) => {
      fileBrowsers.connectionChanged(paneId, status);
      dispatch({ type: "status", paneId, status, reconnecting });
    },
    [dispatch],
  );

  /**
   * A new pane beside the selected one, using the same Host and working directory when known.
   * Non-Terminal panes that can split open a Local terminal beside them.
   */
  const split = (orientation: SplitOrientation, paneId?: string) => {
    if (!focused || !canSplit(focused, paneId)) return;
    const pane = paneId === undefined ? activePane(focused) : tabPanes(focused).find((pane) => pane.id === paneId);
    if (!pane) return;
    const kind: PaneKind = pane.kind === "remote-terminal"
      ? { kind: pane.kind, host: pane.host, initialCwd: terminalCwds.lastReported(pane.id) }
      : pane.kind === "local-terminal"
        ? { kind: pane.kind, cwd: pane.cwd, shellId: pane.shellId }
        : localTerminal;
    dispatch({ type: "split", orientation, pane: newPane(kind), paneId: pane.id });
  };

  // The palette's split actions run the latest `split`, without re-registering on every change.
  const splitRef = useRef(split);
  useEffect(() => {
    splitRef.current = split;
  });
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** The tab whose title is being edited on the tab strip. */
  const [renamingTabId, setRenamingTabId] = useState<string | null>(null);
  const openWindow = useCallback(() => {
    if (!isTauri()) return;
    void newWindow().catch((error: unknown) => {
      console.warn("Could not open a Window", error);
      showToast((t) => t("window.openFailed"), "error");
    });
  }, []);
  const activateTab = useCallback((id: string) => dispatch({ type: "activate", id }), [dispatch]);
  const focusPane = useCallback((paneId: string) => dispatch({ type: "focusPane", paneId }), [dispatch]);
  const openHosts = useMemo(() => openHostPanes(state), [state]);
  const paletteTabs = useMemo(
    (): PaletteTab[] =>
      tabs.map((tab, index) => {
        const kind = activePane(tab).kind;
        const ordinal = tabs.slice(0, index + 1).filter((other) => activePane(other).kind === kind).length;
        const live = paneTitleLive(paneStatus(activePane(tab).id));
        return { id: tab.id, title: tabTitle(tab, t, ordinal, titleSource, privacyMode, { template: titleTemplate, live }) };
      }),
    // A template reads Terminals' live values; opening the palette brings them up to date.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tabs, t, titleSource, titleTemplate, privacyMode, paletteOpen],
  );
  usePaletteActions(
    useMemo(
      (): PaletteAction[] => [
        ...(isTauri() ? [{
          id: "window.new",
          title: t("window.new"),
          shortcut: shortcutLabel("newWindow", shortcuts),
          run: openWindow,
        }] : []),
        ...(canReopenTab ? [{
          id: "tabs.reopenClosed",
          title: t("tabs.reopenClosed"),
          shortcut: shortcutLabel("reopenClosedTab", shortcuts),
          run: reopenClosedTab,
        }] : []),
        {
          id: "terminal.newLocal",
          title: t("tabs.newLocalTerminal"),
          shortcut: shortcutLabel("newTab", shortcuts),
          run: openLocalTerminal,
        },
        ...(focusedOutput && focusedPaneId ? terminalOutputKinds.map((kind) => ({
          id: `terminal.${kind}`,
          title: t(`terminal.${kind}.${focusedOutput[kind] ? "stop" : "start"}`),
          run: () => void terminalOutputs.toggle(focusedPaneId, kind),
        })) : []),
        { id: "home.open", title: t("palette.actions.goHome"), keywords: [t("palette.keywords.hosts")], run: openHome },
        { id: "files.openSftp", title: t("sftp.open"), run: pickSftpHost },
        { id: "transfers.open", title: t("transfers.open"), run: openTransfers },
        {
          id: "privacyMode.toggle",
          title: t(privacyMode ? "privacyMode.turnOff" : "privacyMode.turnOn"),
          run: togglePrivacyMode,
        },
        ...(canSplitFocused ? [
          {
            id: "workspace.splitRight",
            title: t("tabs.splitRight"),
            shortcut: shortcutLabel("splitRight", shortcuts),
            run: () => splitRef.current("horizontal"),
          },
          {
            id: "workspace.splitDown",
            title: t("tabs.splitDown"),
            shortcut: shortcutLabel("splitDown", shortcuts),
            run: () => splitRef.current("vertical"),
          },
        ] : []),
        {
          id: "settings.open",
          title: t("palette.actions.openSettings"),
          keywords: [t("palette.keywords.preferences")],
          shortcut: shortcutLabel("settings", shortcuts),
          run: openSettings,
        },
        ...(actionableUpdate
          ? [
              {
                id: "updates.review",
                title: t("updates.paletteAction", { version: actionableUpdate.version }),
                keywords: [t("updates.keywords")],
                run: () => updatesStore.getState().openReview(),
              },
            ]
          : []),
        ...(updatable
          ? [
              {
                id: "updates.check",
                title: t("updates.check"),
                keywords: [t("updates.keywords")],
                run: () => void updatesStore.getState().check("manual"),
              },
            ]
          : []),
      ],
      [t, canReopenTab, reopenClosedTab, openLocalTerminal, openWindow, openHome, openSettings, openTransfers, pickSftpHost, canSplitFocused, privacyMode, shortcuts, focusedOutput, focusedPaneId, actionableUpdate],
    ),
  );

  const focusedTakesInput = useTakesInput(broadcast, hasFocusedTerminal ? focusedPaneId : undefined);
  usePaletteActions(
    useMemo((): PaletteAction[] => focusedTakesInput && !focusedBrowsing && focusedPaneId ? [{
      id: "terminal.timedSend",
      title: t("terminal.timedSend.title"),
      run: () => requestTimedSend({ paneId: focusedPaneId, text: "" }),
    }] : [], [focusedBrowsing, focusedPaneId, focusedTakesInput, t]),
  );
  const timedSendRequest = useStore(timedSendRequests, (snapshot) => snapshot.request);
  // Every Terminal of the Window, named by its tab (and its place in a split tab).
  const timedSendCandidates = useMemo((): TimedSendCandidate[] => timedSendRequest === null ? [] : tabs.flatMap((tab, index) => {
    const title = paletteTabs[index]?.title ?? "";
    const terminals = tabPanes(tab).filter((pane) => pane.kind === "local-terminal" || pane.kind === "remote-terminal");
    return terminals.map((pane, place) => ({
      paneId: pane.id,
      label: terminals.length > 1 ? `${title} · ${t("tabs.pane", { index: place + 1, count: terminals.length })}` : title,
    }));
  }), [paletteTabs, t, tabs, timedSendRequest]);

  usePaletteActions(
    useMemo((): PaletteAction[] => {
      if (focusedLayout?.type !== "split" || !focusedPaneId) return [];
      const neighbors = paneNeighbors(focusedLayout, focusedPaneId);
      return [
        {
          id: "workspace.toggleMaximizePane",
          title: t(paneMaximized ? "tabs.restorePaneLayout" : "tabs.maximizePane"),
          shortcut: shortcutLabel("toggleMaximizePane", shortcuts),
          run: () => dispatch({ type: "toggleMaximizePane" }),
        },
        ...paneFocusShortcuts
          .filter(({ direction }) => neighbors[direction])
          .map(({ name, direction }): PaletteAction => ({
            id: `workspace.${name}`,
            title: t(`tabs.${name}`),
            shortcut: shortcutLabel(name, shortcuts),
            run: () => dispatch({ type: "focusPaneInDirection", direction }),
          })),
        ...paneSwapShortcuts
          .filter(({ direction }) => neighbors[direction])
          .map(({ name, direction }): PaletteAction => ({
            id: `workspace.${name}`,
            title: t(`tabs.${name}`),
            shortcut: shortcutLabel(name, shortcuts),
            run: () => dispatch({ type: "swapPane", direction }),
          })),
        ...paneResizeShortcuts
          .filter(({ direction }) => !paneMaximized && resizePaneInDirection(focusedLayout, focusedPaneId, direction) !== focusedLayout)
          .map(({ name, direction }): PaletteAction => ({
            id: `workspace.${name}`,
            title: t(`tabs.${name}`),
            shortcut: shortcutLabel(name, shortcuts),
            run: () => dispatch({ type: "resizePane", direction }),
          })),
      ];
    }, [dispatch, focusedLayout, focusedPaneId, paneMaximized, shortcuts, t]),
  );

  function runWorkspaceCommand(command: WorkspaceCommand) {
    if (pendingClose || moveInProgress.current > 0) return;
    const tab = activeTab(state);
    switch (command.type) {
      case "newTab":
        return openLocalTerminal();
      case "newWindow":
        return openWindow();
      case "closePane":
        if (tab) requestClose({ type: "closePane", paneId: tab.activePaneId });
        return;
      case "reopenClosedTab":
        return reopenClosedTab();
      case "split":
        return split(command.orientation);
      case "cycleTab":
        return dispatch({ type: "cycle", step: command.step });
      case "toggleMaximizePane":
      case "focusPaneInDirection":
      case "focusPaneNumber":
      case "swapPane":
      case "resizePane":
        return dispatch(command);
      case "cyclePane":
        return dispatch({ type: "cyclePane", step: command.step });
      case "moveTab":
        if (tab) dispatch({ type: "move", id: tab.id, to: tabs.indexOf(tab) + command.step });
        return;
      case "renameTab": {
        // The tab with keyboard focus on the strip, else the active one.
        const target = tabs.find(({ id }) => document.activeElement?.id === tabButtonId(id)) ?? tab;
        if (target) setRenamingTabId(target.id);
        return;
      }
      case "toggleFocusMode":
        return toggleFocusMode();
      case "toggleBroadcast":
        return toggleBroadcast(command.scope);
      case "openPalette":
        return setPaletteOpen((open) => !open);
      case "openSettings":
        return openSettings();
      case "zoomTerminalFont":
        return zoomTerminalFont(command.step);
      case "goToTab": {
        const target = tabs.at(command.index);
        if (target) dispatch({ type: "activate", id: target.id });
        return;
      }
    }
  }
  const [paneNumbersShown, setPaneNumbersShown] = useState(false);
  const [shortcutSequence, setShortcutSequence] = useState<string | null>(null);
  const shortcutCapture = useWorkspaceShortcuts(platform, runWorkspaceCommand, tabActivity.prepareSound, {
    canShow: () => {
      const tab = activeTab(state);
      return !pendingClose && moveInProgress.current === 0 && tab?.layout.type === "split" && !tab.paneMaximized;
    },
    onChange: setPaneNumbersShown,
  }, setShortcutSequence);

  const hosts = useHosts((s) => s.tree.hosts);
  const forwardStates = useForwards((s) => s.states);
  const held = useConnections((s) => s.held);
  const connectingHeld = useConnections((s) => s.connecting);
  const running = useMemo(() => runningForwards({ states: forwardStates }), [forwardStates]);
  const connected = useMemo(() => activeConnections(connectedHosts(state), running, hosts, held), [state, running, hosts, held]);
  const forwards = runningRules(running, hosts).map(({ rule, port }) => forwardStatusText(rule, t, privacyMode, port));
  const waiting = runningRules(waitingForwards({ states: forwardStates }), hosts)
    .map(({ rule, port }) => forwardStatusText(rule, t, privacyMode, port));
  const reconnecting = reconnectingHosts(state);
  // "Connect only" Hosts can be disconnected from the palette.
  const heldHosts = useMemo(() => hosts.filter((host) => held.includes(host.id)), [hosts, held]);
  usePaletteActions(
    useMemo(
      (): PaletteAction[] =>
        heldHosts.map((host) => ({
          id: `connections.disconnect.${host.id}`,
          title: t("palette.actions.disconnectHost", { name: host.name }),
          run: () => void connectionsStore.getState().disconnect(host.id),
        })),
      [heldHosts, t],
    ),
  );
  const transferList = useTransfers((s) => s.transfers);
  const interruptions = useMemo(() => interruptionCounts(connected, transferList, running), [connected, transferList, running]);
  const transferSpeeds = useTransfers((s) => s.speeds);
  const transfers = transferSummary(transferList, transferSpeeds);
  const connections = useMemo(() => hostConnections(connected, state, connectingHeld), [connected, state, connectingHeld]);
  const temporaryHosts = useMemo(() => {
    const ids = new Set<HostId>();
    for (const pane of tabs.flatMap(tabPanes)) {
      if ("host" in pane && isTemporaryHost(pane.host)) ids.add(pane.host.id);
    }
    return ids;
  }, [tabs]);
  const previousTemporaryHosts = useRef(new Set<HostId>());
  useEffect(() => {
    for (const id of previousTemporaryHosts.current) {
      if (!temporaryHosts.has(id)) void forgetTemporaryHost(id);
    }
    previousTemporaryHosts.current = new Set(temporaryHosts);
  }, [temporaryHosts]);
  const attachDurable = (host: Host, id: string) => {
    rememberHostOpened(host.id);
    // From 0: the whole of what the helper holds, its hidden startup left out.
    openTab({ kind: "remote-terminal", host, durable: { id, from: 0 } });
  };
  const hostsController = useHostsController({ open: openRemoteTerminal, openAll: openSelectedHosts, openSftp, openForwards, attachDurable }, (host) => {
    // Saving already moved the backend entry out of the temporary registry.
    previousTemporaryHosts.current.delete(host.id);
    dispatch({ type: "saveTemporaryHost", host });
  });
  const focusedTemporaryHost = focusedPane && "host" in focusedPane && isTemporaryHost(focusedPane.host)
    ? focusedPane.host
    : undefined;
  const savedConnections = useMemo(() => new Map([...connections].filter(([id]) => !temporaryHosts.has(id))), [connections, temporaryHosts]);
  useRecordHostConnections(savedConnections);
  useEffect(() => forgetDirectoriesOfDeletedHosts(hostsStore), []);
  useEffect(() => forgetIgnoredPortsOfDeletedHosts(hostsStore), []);
  const filePanelPane: FilePanelPane | undefined =
    focusedPane?.kind === "remote-terminal"
      ? { id: focusedPane.id, host: focusedPane.host, status: focusedPane.status ?? "connecting" }
      : undefined;
  const filePanelPeers = useMemo(() => tabs.flatMap(tabPanes).flatMap((pane) =>
    pane.kind === "remote-terminal" && pane.status === "connected"
      ? [{ id: pane.id, host: pane.host, status: pane.status }]
      : []), [tabs]);
  useRetainRemoteFilePanels(remoteTerminalPaneIds(state));
  useEffect(() => {
    if (!resourceHistories.size) return;
    const connectedGenerations = new Map(tabs.flatMap(tabPanes).flatMap((pane) =>
      pane.kind === "remote-terminal" && pane.status === "connected" && pane.terminalId !== undefined
        ? [[pane.terminalId, pane.connectionGeneration ?? 0] as const] : []));
    for (const [id, history] of resourceHistories) {
      if (connectedGenerations.get(id) !== history.generation) resourceHistories.delete(id);
    }
  }, [resourceHistories, tabs]);

  return (
    <ShortcutCaptureContext.Provider value={shortcutCapture}>
      <DiagnosticsPaletteActions />
      <BackupPaletteActions />
      <BackupDialogs />
      <SyncPaletteActions />
      <SyncDialogs />
      {platform === "mac" && isTauri() && (
        <MacosMenu shortcuts={shortcuts} canClosePane={Boolean(focused) && !pendingClose} runWorkspaceCommand={runWorkspaceCommand} />
      )}
      <WorkspaceDragContext>
        <AppShell
          movingTab={moving}
          sidebar={{
            hosts: <HostsPanel controller={hostsController} connections={connections} />,
            forwards: <ForwardsSidebar onOpenForwards={openForwards} />,
            snippets: <SnippetsSidebar
              broadcast={broadcast}
              paneId={hasFocusedTerminal ? focusedPaneId : undefined}
              hostId={focusedPane?.kind === "remote-terminal" ? focusedPane.host.id : undefined}
              host={focusedPane?.kind === "remote-terminal" ? focusedPane.host : undefined}
              hosts={hosts}
            />,
          }}
          nav={{
            activeKind: focusedPane?.kind ?? null,
            onHome: openHome,
            onSftp: pickSftpHost,
            onLocalTerminal: openLocalTerminal,
            onSettings: openSettings,
            hasUpdate: actionableUpdate !== null,
          }}
          tabs={
            <TabStrip
              activity={tabActivity}
              tabs={tabs}
              hosts={hosts}
              activeId={activeId}
              platform={platform}
              titleSource={titleSource}
              titleTemplate={titleTemplate}
              renamingId={renamingTabId}
              onRenamingChange={setRenamingTabId}
              onActivate={(id) => dispatch({ type: "activate", id })}
              onTabAction={(action) => {
                switch (action.type) {
                  case "close":
                  case "closeOthers":
                  case "closeRight":
                    requestClose(action);
                    break;
                  default:
                    dispatch(action);
                }
              }}
              onMove={(id, to) => dispatch({ type: "move", id, to })}
              onNewLocalTerminal={openLocalTerminal}
              onNewLocalShell={(shellId) => openTab({ kind: "local-terminal", shellId })}
              onSplit={split}
              onSaveTemporaryHost={hostsController.openTemporaryHostEditor}
              onMoveToWindow={isTauri() ? (tab) => { void moveToWindow(tab); } : undefined}
              onDragOut={isTauri() ? (id, drop) => { void dragTabOut(id, drop); } : undefined}
            />
          }
          workspace={
            <TabPanels
              moving={moving}
              paneNumbers={paneNumbersShown}
              activity={tabActivity}
              broadcast={broadcast}
              tabs={tabs}
              activeId={activeId}
              renderHome={(active) => (
                <HomeView
                  active={active}
                  controller={hostsController}
                  connections={connections}
                  onOpenLocalTerminal={openLocalTerminal}
                  onQuickConnect={openQuickConnect}
                />
              )}
              onFocusPane={(paneId) => dispatch({ type: "focusPane", paneId })}
              onSplitPane={(paneId, orientation) => split(orientation, paneId)}
              onClosePane={(paneId) => requestClose({ type: "closePane", paneId })}
              onEditHost={(host, focus) => hostsController.actions.edit(hosts.find((saved) => saved.id === host.id) ?? host, focus)}
              onQuickConnect={(target) => void openQuickConnect(target)}
              onConnectRestoredPane={(paneId) => dispatch({ type: "connectRestoredPane", paneId })}
              onTitleChange={retitle}
              onRemoteTerminal={(paneId, id, savedHost) => dispatch({ type: "attachRemoteTerminal", paneId, id, savedHost })}
              onDurableTerminal={(paneId, durable, ended) => {
                // A Terminal leaving for another Window keeps its Durable Terminal there.
                if (movingSourcePane(paneId)) return;
                dispatch({ type: "durableTerminal", paneId, durable, ended });
              }}
              onLocalCwd={(paneId, cwd) => dispatch({ type: "localCwd", paneId, cwd })}
              onSftpLinked={(paneId, linked) => dispatch({ type: "sftpLinked", paneId, linked })}
              onTmux={(paneId, change) => dispatch(change.type === "view"
                ? { type: "tmuxView", paneId, active: change.active, resumable: change.resumable }
                : change.type === "session"
                  ? { type: "tmuxSession", paneId, session: change.session }
                  : { type: "tmuxWindows", paneId, windows: change.windows, current: change.current, chrome: change.chrome })}
              onStatusChange={setStatus}
              onTerminalEnded={(paneId, end) => {
                // A Terminal leaving for another Window ends here without its shell ending.
                if (movingSourcePane(paneId)) return;
                dispatch({ type: "terminalEnded", paneId, end, behavior: getSetting(terminalSetting).exitBehavior });
              }}
              onResizeSplit={(tabId, resize) => dispatch({ type: "resizeSplit", tabId, ...resize })}
              onPaneDrop={dispatch}
            />
          }
          fullWorkspace={!focusedPane || focusedPane.kind === "sftp" || focusedPane.kind === "home" || focusedPane.kind === "transfers"}
          filePanel={focusedPane?.kind === "remote-terminal" ? (
            <TerminalDock
              terminalId={focusedPane.status === "connected" ? focusedPane.terminalId ?? null : null}
              generation={focusedPane.connectionGeneration}
              histories={resourceHistories}
              paneId={focusedPane.id}
              view={focusedPane.dockView ?? "files"}
              paused={moving}
              onSelect={(view) => dispatch({ type: "showDockView", paneId: focusedPane.id, view })}
            >
              <FilePanelContent pane={filePanelPane} peers={filePanelPeers} onOpenSftp={openSftp} tabbed />
            </TerminalDock>
          ) : <FilePanelContent />}
          onOpenTransfers={openTransfers}
          updateBanner={<UpdateBanner />}
          status={{
            connected,
            reconnecting,
            forwards,
            waitingForwards: waiting,
            transfers,
            updateNotice: <UpdateNotice />,
            activeRemote: focusedPane?.kind === "remote-terminal" ? focusedPane.host : null,
            activeTerminal: !moving && focusedPane?.kind === "remote-terminal"
              && focusedPane.status === "connected" && focusedPane.terminalId !== undefined
              ? { id: focusedPane.terminalId, generation: focusedPane.connectionGeneration ?? 0 }
              : undefined,
            terminalSize: focusedTerminalSize,
            saveTemporaryHost: focusedTemporaryHost && (() => hostsController.openTemporaryHostEditor(focusedTemporaryHost)),
            browse: focusedPane && focusedBrowsing ? { stop: () => browseModes.stop(focusedPane.id) } : null,
            shortcutSequence,
            broadcast: broadcastMode && {
              scope: broadcastMode.scope,
              tabTitle: broadcastMode.scope === "tab" && broadcastMode.tabId !== activeId
                ? paletteTabs.find((tab) => tab.id === broadcastMode.tabId)?.title
                : undefined,
              groupName: broadcastGroupName,
              stop: broadcast.stop,
              paused: broadcastPaused,
              pause: broadcast.pause,
              resume: broadcast.resume,
            },
          }}
        />
      </WorkspaceDragContext>
      {quickConnectFailed && (
        <p role="alert" className="bg-popover text-destructive fixed inset-x-4 bottom-8 z-10 mx-auto w-fit rounded-md border px-3 py-2 text-sm">
          {t("quickConnect.failed")}
        </p>
      )}
      {startupTabsAcrossWindows !== null && <OpenSshStartupOffer />}
      {hostsController.dialogs}
      <ConflictDialog />
      <FileCompareDialog />
      <TriggerSendDialog />
      <NewBroadcastGroupDialog broadcast={broadcast} />
      <TimedSendDialog broadcast={broadcast} request={timedSendRequest} candidates={timedSendCandidates}
        onClose={() => timedSendRequests.setState({ request: null })} />
      <LaunchRequests
        tabs={tabs}
        focusedPaneId={focusedPaneId}
        broadcast={broadcast}
        onConnect={(target, host) => {
          if (host) openRemoteTerminal(host, undefined, target);
          else void openQuickConnect(target, target);
        }}
        onOpenHost={(host) => openRemoteTerminal(host)}
        onFocusPane={(paneId) => dispatch({ type: "focusPane", paneId })}
      />
      {pendingClose?.durable && (
        <CloseDurableDialog
          count={pendingClose.durable.length}
          busy={pendingClose.count}
          onCancel={() => setPendingClose(null)}
          onKeep={() => closeDurable(false)}
          onEnd={() => closeDurable(true)}
        />
      )}
      {pendingClose && !pendingClose.durable && (
        <CloseTerminalsDialog
          count={pendingClose.count}
          onCancel={() => setPendingClose(null)}
          onConfirm={(skipConfirmation) => {
            if (skipConfirmation) {
              setSetting(workspaceSetting, { ...getSetting(workspaceSetting), confirmClose: false });
            }
            dispatch(pendingClose.action);
            setPendingClose(null);
          }}
        />
      )}
      <CommandDialog
        open={sftpPickerOpen}
        onOpenChange={setSftpPickerOpen}
        title={t("sftp.open")}
        description={t("sftp.chooseHost")}
        showCloseButton={false}
      >
        <CommandInput placeholder={t("sftp.chooseHost")} aria-label={t("sftp.chooseHost")} />
        <CommandList>
          <CommandEmpty>{t(hosts.length ? "hosts.noResultsTitle" : "sftp.noHosts")}</CommandEmpty>
          {hosts.map((host) => (
            <CommandItem
              key={host.id}
              value={host.id}
              keywords={[host.name, host.address, host.user]}
              onSelect={() => {
                setSftpPickerOpen(false);
                openSftp(host);
              }}
            >
              <Server aria-hidden />
              <span className="min-w-0">
                <span className="block truncate font-medium">{workspaceHostName(host, privacyMode)}</span>
                <span className="text-muted-foreground block truncate text-xs">{privacyMode ? privateTarget(host, true) : `${host.user}@${host.address}`}</span>
              </span>
            </CommandItem>
          ))}
        </CommandList>
      </CommandDialog>
      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        tabs={paletteTabs}
        openHosts={openHosts}
        connections={connections}
        commandsPaneId={hasFocusedTerminal ? focusedPaneId : undefined}
        commandsHostId={focusedPane?.kind === "remote-terminal" ? focusedPane.host.id : undefined}
        onOpenHost={openRemoteTerminal}
        onQuickConnect={openQuickConnect}
        onNewHostFrom={hostsController.newHostFrom}
        onActivateTab={activateTab}
        onFocusPane={focusPane}
      />
      <AgentReviewDialog />
      <UpdateDialogHost interruptions={interruptions} />
      <QuitConfirmation interruptions={interruptions} onWindowClosed={broadcast.stop} />
      <QueueQuitDialog forwards={running.length} />
      {isTauri() && <ForwardPrompts />}
    </ShortcutCaptureContext.Provider>
  );
}
