import { ArrowDownUp, Cable, ChevronRight, CircleDot, Columns2, FileText, House, Infinity as DurableIcon, Lock, PanelLeftClose, PanelLeftOpen, Plus, Rows2, Settings, SquareTerminal, Waypoints, X } from "lucide-react";
import {
  useDndMonitor,
  useDraggable,
  useDroppable,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { IconButton } from "@/components/IconButton";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu";
import { agentAccessSetting } from "@/features/agent/agent-access";
import { useConnectionHealths, worstHealth, type ConnectionHealth } from "@/features/connect/connection-health";
import { HostMonogram } from "@/features/hosts/HostMonogram";
import { hueClasses } from "@/features/hosts/hostHue";
import { LocalShellMenu } from "@/features/terminal/LocalShellMenu";
import { terminalOutputs } from "@/features/terminal/terminal-outputs";
import type { TerminalTitleSource } from "@/features/terminal/terminal-prefs";
import type { Host, TemporaryHost } from "@/lib/ipc/hosts";
import { getSetting, setSetting, useSetting } from "@/lib/storage";
import { cn } from "@/lib/utils";
import { TabMenu } from "./TabMenu";
import { useResolvedShortcuts } from "./shortcut-settings";
import { dragData, dragPointer, dragStart, outsideViewport, type WorkspaceDragData } from "./workspace-drag";
import { shortcutLabel, type Platform } from "./shortcuts";
import { tabSeen, type TabActivity } from "./tab-activity";
import { strongestTabStatus, tabCommandStatus, tabStatusLabels } from "./tab-status";
import { TabStatusIndicator } from "./TabStatusIndicator";
import { usePaneStatuses } from "./use-pane-statuses";
import { paneTitleLive } from "./title-template";
import { privacyModeSetting, workspaceHostName } from "./privacy-mode";
import { groupTabsByHost, groupTmuxTabs, type TabGroup } from "./tab-groups";
import { workspaceSetting } from "./workspace-prefs";
import {
  activePane,
  canSplit,
  tabHue,
  tabId,
  tabPanelId,
  tabDurableState,
  tabPanes,
  tabStatus,
  tabTitle,
  type ConnectionStatus,
  type DurableState,
  type PaneKind,
  type SplitOrientation,
  type Tab,
  type TabMenuAction,
} from "./tabs";

/**
 * A tab released outside the Window: the pointer (`x`, `y`) and where the drag started
 * (`grabX`, `grabY`), in this Window's client coordinates.
 */
export interface TabDragOut {
  x: number;
  y: number;
  grabX: number;
  grabY: number;
}

interface TabStripProps {
  activity: TabActivity;
  tabs: Tab[];
  hosts: readonly Host[];
  activeId: string | null;
  platform: Platform;
  titleSource: TerminalTitleSource;
  /** The Terminal tab title when `titleSource` is `template`; the default template when missing. */
  titleTemplate?: string;
  onActivate(id: string): void;
  onTabAction(action: TabMenuAction): void;
  /** Drop the dragged tab `id` at index `to`. */
  onMove(id: string, to: number): void;
  onNewLocalTerminal(): void;
  onNewLocalShell(id: string): void;
  onSplit(orientation: SplitOrientation): void;
  onSaveTemporaryHost?(host: TemporaryHost): void;
  onMoveToWindow?(tab: Tab): void;
  /** A tab dragged out of the Window and released there. */
  onDragOut?(id: string, drop: TabDragOut): void;
  /** The tab whose title is being edited in place (F2, or Rename tab in its menu). */
  renamingId?: string | null;
  /** Starts editing a tab's title in place, or ends it (`null`). */
  onRenamingChange(id: string | null): void;
}

/** A Durable Terminal's tab mark: attached, detached (the shell runs on), ended. */
const durableTone: Record<DurableState, string> = {
  attached: "text-success",
  detached: "text-warning",
  ended: "text-muted-foreground",
};

const statusDot: Record<ConnectionStatus, string> = {
  connecting: "bg-warning",
  connected: "bg-success",
  disconnected: "bg-destructive",
};

/** A connected tab's dot while its Connection is slow or does not answer. */
const healthDot: Record<Exclude<ConnectionHealth, "normal">, string> = {
  slow: "bg-warning",
  unresponsive: "bg-destructive motion-safe:animate-pulse",
};

/** The Connection dot's colour: its status, or its health while connected. */
function connectionDot(status: ConnectionStatus, health: ConnectionHealth): string {
  return status === "connected" && health !== "normal" ? healthDot[health] : statusDot[status];
}

/** Where a dragged tab would land: before or after the tab under the pointer. */
interface DropTarget {
  id: string;
  side: "before" | "after";
}

const kindIcons = {
  home: House,
  "local-terminal": SquareTerminal,
  "remote-terminal": SquareTerminal,
  sftp: SquareTerminal,
  settings: Settings,
  transfers: ArrowDownUp,
  "port-forwards": Waypoints,
  "tmux-pane": SquareTerminal,
} satisfies Record<PaneKind["kind"], unknown>;

/**
 * Compact pill tabs on the window ground; the active one is raised (surface fill, 1px border).
 * Arrow keys move between tabs, Delete and middle-click close, dragging reorders. A Host's tab
 * shows its Host tile, a Connection dot named in the tooltip, and an underline in the Host's hue.
 */
export function TabStrip({
  activity,
  tabs,
  hosts,
  activeId,
  platform,
  titleSource,
  titleTemplate,
  onActivate,
  onTabAction,
  onMove,
  onNewLocalTerminal,
  onNewLocalShell,
  onSplit,
  onSaveTemporaryHost,
  onMoveToWindow,
  onDragOut,
  renamingId = null,
  onRenamingChange,
}: TabStripProps) {
  const { t } = useTranslation();
  const shortcuts = useResolvedShortcuts(platform);
  const activityState = useStore(activity.store);
  const { flashing } = activityState;
  const paneStatuses = usePaneStatuses(tabs.flatMap((tab) => tabPanes(tab).map(({ id }) => id)));
  const statusOf = (tab: Tab) => tabCommandStatus(
    tabPanes(tab).map(({ id }) => paneStatuses.get(id) ?? {}),
    tabSeen(activityState, tab.id),
  );
  const savedById = useMemo(() => new Map(hosts.map((host) => [host.id, host])), [hosts]);
  const outputs = useStore(terminalOutputs.store);
  const [{ enabled: agentEnabled }] = useSetting(agentAccessSetting);
  const [privacyMode] = useSetting(privacyModeSetting);
  const healths = useConnectionHealths();
  const healthOf = (panes: readonly { id: string }[]) => worstHealth(panes.map(({ id }) => healths.pane(id)));
  const [{ tabOrientation, verticalTabsCompact, groupTabsByHost: grouping }] = useSetting(workspaceSetting);
  const vertical = tabOrientation === "vertical";
  const compact = vertical && verticalTabsCompact;
  const groups = useMemo((): TabGroup[] => vertical && grouping
    ? groupTabsByHost(tabs)
    : groupTmuxTabs(tabs), [grouping, tabs, vertical]);
  const ordered = groups.flatMap((group) => group.type === "tab" ? [group.tab] : group.tabs);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  // A collapsed Host group opens while one of its tabs is renamed, so the field has somewhere to be.
  const isCollapsed = (group: Extract<TabGroup, { type: "host" }>) =>
    collapsed.has(group.host.id) && !group.tabs.some(({ id }) => id === renamingId);
  const visible = groups.flatMap((group) => {
    if (group.type === "tab") return [group.tab];
    return group.type === "host" && isCollapsed(group) ? [] : group.tabs;
  });
  const focusableTabId = visible.find((tab) => tab.id === activeId)?.id ?? visible[0]?.id;

  function toggleHost(hostId: string) {
    setCollapsed((closed) => {
      const next = new Set(closed);
      if (next.has(hostId)) next.delete(hostId);
      else next.add(hostId);
      return next;
    });
  }

  function toggleCompact() {
    const prefs = getSetting(workspaceSetting);
    setSetting(workspaceSetting, { ...prefs, verticalTabsCompact: !prefs.verticalTabsCompact });
  }
  const selected = tabs.find((tab) => tab.id === activeId);
  const [dragging, setDragging] = useState<string | null>(null);
  const [drop, setDrop] = useState<DropTarget | null>(null);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target;
    if (!(target instanceof HTMLElement) || !event.currentTarget.contains(target) || target.getAttribute("role") !== "tab") return;
    const index = visible.findIndex((tab) => tabId(tab.id) === target.id);
    if (event.key === "Delete") {
      event.preventDefault();
      const tab = visible[index];
      if (tab && !tab.locked) onTabAction({ type: "close", id: tab.id });
      return;
    }
    const step = vertical ? { ArrowDown: 1, ArrowUp: -1 }[event.key] : { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    let next: Tab | undefined;
    if (step !== undefined) next = visible[(index + step + visible.length) % visible.length];
    if (event.key === "Home") next = visible[0];
    if (event.key === "End") next = visible.at(-1);
    if (!next) return;
    event.preventDefault();
    onActivate(next.id);
    document.getElementById(tabId(next.id))?.focus();
  };

  /** Which side of the tab under the pointer the dragged tab would land on. */
  const dropAt = (event: DragMoveEvent): DropTarget | null => {
    const over = dragData(event.over);
    const active = dragData(event.active);
    if (active?.type !== "tab" || over?.type !== "tab" || over.tabId === active.tabId) return null;
    const rect = event.over!.rect;
    const pointer = dragPointer(event);
    const before = vertical ? pointer.y < rect.top + rect.height / 2 : pointer.x < rect.left + rect.width / 2;
    return { id: over.tabId, side: before ? "before" : "after" };
  };

  const showDrop = (event: DragMoveEvent) => {
    const next = dropAt(event);
    setDrop((current) => (current?.id === next?.id && current?.side === next?.side ? current : next));
  };

  const endDrag = (event: DragEndEvent | null) => {
    const target = event && dropAt(event);
    const id = dragging;
    setDragging(null);
    setDrop(null);
    if (id && event && onDragOut) {
      const pointer = dragPointer(event);
      if (outsideViewport(pointer, window.innerWidth, window.innerHeight)) {
        const grab = dragStart(event);
        onDragOut(id, { ...pointer, grabX: grab.x, grabY: grab.y });
        return;
      }
    }
    if (!id || !target) return;
    const from = tabs.findIndex((tab) => tab.id === id);
    let to = tabs.findIndex((tab) => tab.id === target.id) + (target.side === "after" ? 1 : 0);
    if (from < to) to -= 1;
    if (to !== from) onMove(id, to);
  };

  // The workspace's drag context: a tab also drops onto panes (`TabPanels`).
  useDndMonitor({
    onDragStart: (event: DragStartEvent) => {
      const active = dragData(event.active);
      if (active?.type === "tab") setDragging(active.tabId);
    },
    onDragMove: showDrop,
    onDragOver: showDrop,
    onDragEnd: endDrag,
    onDragCancel: () => endDrag(null),
  });

  const ordinals = new Map<string, number>();
  const kinds = new Map<PaneKind["kind"], number>();
  for (const tab of tabs) {
    const kind = activePane(tab).kind;
    const ordinal = (kinds.get(kind) ?? 0) + 1;
    kinds.set(kind, ordinal);
    ordinals.set(tab.id, ordinal);
  }

  function sharesTerminal(tab: Tab) {
    return agentEnabled && tabPanes(tab).some((pane) => {
      if (pane.kind !== "remote-terminal" || !pane.savedHostTerminal) return false;
      const permission = savedById.get(pane.host.id)?.agentAccess;
      return permission === "read" || permission === "approval";
    });
  }

  function renderTab(tab: Tab, grouped = false, hidden = false) {
    const active = tab.id === activeId;
    const pane = activePane(tab);
    const host = "host" in pane ? savedById.get(pane.host.id) ?? pane.host : undefined;
    const title = tabTitle(tab, t, ordinals.get(tab.id)!, titleSource, privacyMode, titleTemplate === undefined
      ? undefined
      : { template: titleTemplate, live: paneTitleLive(paneStatuses.get(pane.id)) });
    const status = tabStatus(tab);
    const health = healthOf(tabPanes(tab));
    const durable = tabDurableState(tab);
    const commandStatus = statusOf(tab);
    const bellRang = flashing.has(tab.id);
    const panes = tabPanes(tab);
    const logging = panes.some(({ id }) => outputs.get(id)?.log);
    const recording = panes.some(({ id }) => outputs.get(id)?.recording);
    const agentShared = sharesTerminal(tab);
    const details = [
      status && t(`tabs.status.${status}`),
      status === "connected" && health !== "normal" && t(`tabs.health.${health}`),
      durable && t(`tabs.durable.${durable}`),
      tab.locked && t("tabs.locked"),
      tab.tmux && t("tabs.tmuxWindow"),
      ...tabStatusLabels(commandStatus, t),
      bellRang && t("tabs.terminalBell"),
      logging && t("terminal.log.active"),
      recording && t("terminal.recording.active"),
      agentShared && t("agentAccess.sharedTerminal"),
    ].filter(Boolean).join(", ");
    const label = details ? `${title} (${details})` : title;
    const TabIcon = tab.layout.type === "split"
      ? tab.layout.orientation === "horizontal" ? Columns2 : Rows2
      : kindIcons[pane.kind];
    const hue = tabHue(tab, host);
    const renaming = tab.id === renamingId;
    return (
      <DraggableTab
        key={tab.id}
        id={tab.id}
        hidden={hidden}
        className={cn(
          "group/tab relative flex h-7 shrink-0 items-center rounded-lg border transition-[color,background-color,border-color,box-shadow] duration-150 ease-[var(--ease-out)] data-dragging:opacity-50",
          vertical ? "w-full min-w-0" : "max-w-52 min-w-28",
          active
            ? "bg-surface text-foreground border-border surface-specular font-medium"
            : "text-muted-foreground hover:bg-accent hover:text-foreground border-transparent",
        )}
        onAuxClick={() => !tab.locked && onTabAction({ type: "close", id: tab.id })}
        menu={<TabMenu
          tab={tab}
          vertical={vertical}
          onRename={() => onRenamingChange(tab.id)}
          onSaveTemporaryHost={onSaveTemporaryHost}
          onMoveToWindow={onMoveToWindow}
          onAction={(action) => {
            if (vertical && action.type === "closeRight") {
              const index = ordered.findIndex(({ id }) => id === tab.id);
              onTabAction({ ...action, after: ordered.slice(index + 1).map(({ id }) => id) });
            } else {
              onTabAction(action);
            }
          }}
        />}
      >
        {drop?.id === tab.id && dragging !== tab.id && (
          <span
            aria-hidden
            className={cn(
              "bg-ring absolute rounded-full",
              vertical
                ? cn("inset-x-1 h-0.5", drop.side === "before" ? "-top-0.5" : "-bottom-0.5")
                : cn("inset-y-1 w-0.5", drop.side === "before" ? "-left-0.5" : "-right-0.5"),
            )}
          />
        )}
        <button
          id={tabId(tab.id)}
          type="button"
          role="tab"
          aria-selected={active}
          aria-controls={tabPanelId(tab.id)}
          aria-keyshortcuts={tab.locked ? undefined : "Delete"}
          aria-label={label}
          tabIndex={!hidden && tab.id === focusableTabId ? 0 : -1}
          title={label}
          className={cn(
            "focus-visible:ring-ring/50 flex h-full min-w-0 items-center gap-2 rounded-lg outline-none focus-visible:ring-[3px]",
            renaming && !compact ? "shrink-0" : "flex-1",
            compact ? "justify-center" : cn("pr-1 pl-2.5", grouped && "pl-4"),
          )}
          onClick={() => onActivate(tab.id)}
        >
          {host ? (
            <HostMonogram host={{ ...host, name: workspaceHostName(host, privacyMode) }}>
              {status && <span
                data-status={status}
                data-health={health}
                className={cn(
                  "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1",
                  active ? "ring-surface" : "ring-background",
                  connectionDot(status, health),
                  status === "connecting" && "motion-safe:animate-pulse",
                )}
              />}
            </HostMonogram>
          ) : (
            <TabIcon className="size-3.5 shrink-0 opacity-70" aria-hidden />
          )}
          {!compact && !renaming && <span className="truncate">{title}</span>}
          {renaming ? null : <TabStatusIndicator status={commandStatus} compact={compact} />}
          {durable && <DurableIcon aria-hidden data-durable={durable} className={cn(
            "size-3 shrink-0",
            durableTone[durable],
            compact && "absolute top-0.5 right-1 size-2.5",
          )} />}
          {logging && <FileText aria-hidden className={cn(
            "text-warning size-3 shrink-0",
            compact && "absolute bottom-0.5 left-1 size-2.5",
          )} />}
          {recording && <CircleDot aria-hidden className={cn(
            "text-primary size-3 shrink-0",
            compact && "absolute top-0.5 left-1 size-2.5",
          )} />}
          {agentShared && <Cable aria-hidden data-agent-access className={cn(
            "text-primary size-3 shrink-0",
            compact && "absolute bottom-0.5 right-1 size-2.5",
          )} />}
          {bellRang && <span aria-hidden data-terminal-bell className="pointer-events-none absolute inset-0 rounded-lg" />}
        </button>
        {renaming && (
          <TabTitleField
            title={title}
            compact={compact}
            onDone={(next) => {
              onRenamingChange(null);
              if (next !== undefined && next !== title) onTabAction({ type: "renameTab", id: tab.id, title: next });
            }}
          />
        )}
        {hue && (
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute inset-x-2.5 -bottom-px h-0.5 rounded-full transition-opacity duration-150",
              !tab.color && hueClasses[hue].line,
              !tab.color && !active && "opacity-40",
            )}
            style={tab.color ? { backgroundColor: `var(--ansi-${tab.color}-ink)` } : undefined}
          />
        )}
        {renaming ? null : tab.locked ? (
          <span aria-hidden className={cn(
            "text-muted-foreground grid shrink-0 place-items-center",
            compact ? "absolute right-0.5 bottom-0.5 size-3" : "mr-1 size-5",
          )}>
            <Lock className={compact ? "size-2.5" : "size-3.5"} />
          </span>
        ) : (
          <button
            type="button"
            tabIndex={-1}
            aria-label={t("tabs.close", { title })}
            className={cn(
              "text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring/50 grid shrink-0 place-items-center rounded-md transition-[opacity,background-color,color,transform] duration-120 ease-[var(--ease-out)] active:scale-90 outline-none focus-visible:opacity-100 focus-visible:ring-2",
              compact ? "absolute right-0 bottom-0 size-4" : "mr-1 size-5",
              (compact || !active) && "opacity-0 group-hover/tab:opacity-100",
            )}
            onClick={() => onTabAction({ type: "close", id: tab.id })}
          >
            <X className={compact ? "size-3" : "size-3.5"} aria-hidden />
          </button>
        )}
      </DraggableTab>
    );
  }

  return (
    <div className={cn(
      "flex h-full min-w-0 flex-1 gap-1",
      vertical ? "min-h-0 flex-col" : "items-center",
    )}>
      <div
        id="workspace-tabs"
        role="tablist"
        aria-label={t("tabs.listLabel")}
        aria-orientation={tabOrientation}
        className={cn(
          "flex min-w-0 gap-1 [scrollbar-width:none]",
          vertical ? "min-h-0 flex-1 flex-col overflow-y-auto" : "items-center overflow-x-auto",
        )}
        onKeyDown={onKeyDown}
      >
        {groups.flatMap((group) => {
          if (group.type === "tab") return [renderTab(group.tab)];
          if (group.type === "tmux") {
            return [
              <div
                key={`tmux:${group.view}`}
                role="presentation"
                data-tmux-group
                className={cn(
                  "border-border flex min-w-0 shrink-0 gap-1 rounded-[10px] border border-dashed p-px",
                  vertical ? "flex-col" : "items-center",
                )}
              >
                {!compact && <span aria-hidden className="text-muted-foreground shrink-0 px-1.5 font-mono text-xs">tmux</span>}
                {group.tabs.map((tab) => renderTab(tab))}
              </div>,
            ];
          }
          const closed = isCollapsed(group);
          const commandStatus = closed ? strongestTabStatus(group.tabs.map(statusOf)) : null;
          const bellRang = closed && group.tabs.some(({ id }) => flashing.has(id));
          const agentShared = closed && group.tabs.some(sharesTerminal);
          const current = closed && group.tabs.some(({ id }) => id === activeId);
          const host = savedById.get(group.host.id) ?? group.host;
          const name = workspaceHostName(host, privacyMode);
          const panes = closed ? group.tabs.flatMap(tabPanes) : [];
          const status = panes.some((pane) => "reconnecting" in pane && pane.reconnecting)
            ? "connecting"
            : (["connected", "connecting", "disconnected"] as const)
              .find((status) => panes.some((pane) => pane.status === status));
          const title = t("tabs.hostGroup", { name });
          const health = healthOf(panes);
          const label = [
            title,
            status && t(`tabs.status.${status}`),
            status === "connected" && health !== "normal" && t(`tabs.health.${health}`),
            ...tabStatusLabels(commandStatus, t),
            bellRang && t("tabs.terminalBell"),
            agentShared && t("agentAccess.sharedTerminal"),
          ].filter(Boolean).join(", ");
          return [
            <button
              key={`host:${group.host.id}`}
              type="button"
              aria-expanded={!closed}
              aria-current={current || undefined}
              aria-controls={group.tabs.map(({ id }) => tabId(id)).join(" ")}
              aria-label={label}
              title={label}
              className={cn(
                "hover:bg-accent focus-visible:ring-ring/50 relative flex h-7 w-full min-w-0 shrink-0 items-center gap-1 rounded-lg text-xs outline-none focus-visible:ring-[3px]",
                current ? "bg-surface text-foreground" : "text-muted-foreground",
                compact ? "justify-center gap-0.5" : "px-2",
              )}
              onClick={() => toggleHost(group.host.id)}
            >
              <ChevronRight aria-hidden className={cn("shrink-0 transition-transform duration-150 ease-[var(--ease-out)]", compact ? "size-3" : "size-3.5", !closed && "rotate-90")} />
              <HostMonogram host={{ ...host, name }}>
                {status && <span
                  aria-hidden
                  data-status={status}
                  data-health={health}
                  className={cn(
                    "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1",
                    current ? "ring-surface" : "ring-background",
                    connectionDot(status, health),
                    status === "connecting" && "motion-safe:animate-pulse",
                  )}
                />}
              </HostMonogram>
              {!compact && <span className="truncate">{name}</span>}
              <TabStatusIndicator status={commandStatus} compact={compact} />
              {agentShared && <Cable aria-hidden className={cn(
                "text-primary size-3 shrink-0",
                compact && "absolute bottom-0.5 right-1 size-2.5",
              )} />}
              {bellRang && <span aria-hidden data-terminal-bell className="pointer-events-none absolute inset-0 rounded-lg" />}
            </button>,
            ...group.tabs.map((tab) => renderTab(tab, true, closed)),
          ];
        })}
      </div>
      <div className={cn(
        vertical ? "flex shrink-0 items-center justify-center gap-1" : "contents",
        compact && "flex-col",
      )}>
        <div className={cn("flex shrink-0 items-center", compact && "flex-col")}>
          <IconButton
            label={t("tabs.newLocalTerminal")}
            shortcut={shortcutLabel("newTab", shortcuts)}
            tooltipSide={vertical ? "right" : "bottom"}
            onClick={onNewLocalTerminal}
          >
            <Plus />
          </IconButton>
          <LocalShellMenu vertical={vertical} onSelect={onNewLocalShell} />
        </div>
        {!vertical && <div data-tauri-drag-region className="h-full min-w-4 flex-1" />}
        {selected && canSplit(selected) && (
          <>
            <IconButton
              label={t("tabs.splitRight")}
              shortcut={shortcutLabel("splitRight", shortcuts)}
              tooltipSide={vertical ? "right" : "bottom"}
              onClick={() => onSplit("horizontal")}
            >
              <Columns2 />
            </IconButton>
            <IconButton
              label={t("tabs.splitDown")}
              shortcut={shortcutLabel("splitDown", shortcuts)}
              tooltipSide={vertical ? "right" : "bottom"}
              onClick={() => onSplit("vertical")}
            >
              <Rows2 />
            </IconButton>
          </>
        )}
        {vertical && (
          <IconButton
            label={t(compact ? "tabs.showTitles" : "tabs.showIconsOnly")}
            tooltipSide="right"
            onClick={toggleCompact}
          >
            {compact ? <PanelLeftOpen /> : <PanelLeftClose />}
          </IconButton>
        )}
      </div>
    </div>
  );
}

/** One tab: draggable by its body (after a 4px move, so clicks still activate) onto tabs and panes, and a drop target. */
function DraggableTab({
  id,
  className,
  hidden,
  onAuxClick,
  menu,
  children,
}: {
  id: string;
  hidden: boolean;
  className: string;
  /** Middle-click. */
  onAuxClick(): void;
  menu: ReactNode;
  children: ReactNode;
}) {
  const data = { type: "tab", tabId: id } satisfies WorkspaceDragData;
  const drag = useDraggable({ id: `tab:${id}`, data });
  const drop = useDroppable({ id: `tab:${id}`, data });
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          ref={(el) => {
            drag.setNodeRef(el);
            drop.setNodeRef(el);
          }}
          {...drag.listeners}
          data-tab={id}
          data-dragging={drag.isDragging || undefined}
          hidden={hidden}
          className={className}
          onAuxClick={(event) => {
            if (event.button === 1) onAuxClick();
          }}
        >
          {children}
        </div>
      </ContextMenuTrigger>
      {menu}
    </ContextMenu>
  );
}

/**
 * A tab's title edited in place: Enter saves, Esc keeps the title, leaving the field saves.
 * `onDone` gets the typed title, or `undefined` to keep it; after Enter and Esc the tab has focus again.
 */
function TabTitleField({ title, compact, onDone }: { title: string; compact: boolean; onDone(title: string | undefined): void }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(title);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (next: string | undefined, refocus: boolean) => {
    if (done.current) return;
    done.current = true;
    const tab = ref.current?.closest("[data-tab]")?.querySelector<HTMLElement>('[role="tab"]');
    onDone(next);
    if (refocus) tab?.focus();
  };
  return (
    <input
      ref={ref}
      value={draft}
      aria-label={t("tabs.title")}
      title={t("tabs.renameHint")}
      spellCheck={false}
      className={cn(
        "bg-background text-foreground focus-visible:ring-ring/50 h-6 min-w-0 rounded-md border px-1.5 text-sm outline-none focus-visible:ring-2",
        compact ? "absolute top-0.5 left-0 z-20 w-48 shadow-overlay" : "mr-1 flex-1",
      )}
      // Selecting text with the pointer must not drag the tab.
      onPointerDown={(event) => event.stopPropagation()}
      onChange={(event) => setDraft(event.target.value)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") {
          event.preventDefault();
          finish(draft, true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          finish(undefined, true);
        }
      }}
      onBlur={() => finish(draft, false)}
    />
  );
}
