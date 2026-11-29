import { useEffect, useState, type CSSProperties, type ReactNode, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useDndMonitor, useDraggable, useDroppable, type DragMoveEvent } from "@dnd-kit/core";
import { GripHorizontal, Radio } from "lucide-react";
import { useStore } from "zustand";
import { IconButton } from "@/components/IconButton";
import { Button } from "@/components/ui/button";
import { PortForwardsPanel } from "@/features/forwards/PortForwardsPanel";
import { SettingsPage } from "@/features/settings/SettingsPage";
import { GlobalTransfersPane } from "@/features/transfers/GlobalTransfersPane";
import { LocalTerminalView } from "@/features/terminal/LocalTerminalView";
import { SftpWorkspace } from "@/features/files/SftpWorkspace";
import { terminalCwds } from "@/features/files/terminalCwds";
import { TerminalPaneMenuContext } from "@/features/terminal/terminal-pane-menu";
import { RemoteTerminalView } from "@/features/terminal/RemoteTerminalView";
import { TmuxPaneView } from "@/features/tmux/TmuxPaneView";
import type { TmuxWorkspaceChange } from "@/features/tmux/tmux-view";
import { useTmuxArea } from "@/features/tmux/use-tmux-area";
import type { HostEditorFocus } from "@/features/hosts/hostForm";
import type { Host, QuickConnectTarget } from "@/lib/ipc/hosts";
import type { DurableTerminalRef, TerminalId } from "@/lib/ipc/terminal";
import { cn } from "@/lib/utils";
import { BroadcastPaneContext, broadcastGroupOf, isBroadcastRecipient, leftBroadcast, type Broadcast } from "./broadcast";
import { PaneDivider } from "./PaneDivider";
import { paneDropZone, positionPanes, resizePaneLayout, type PaneBounds, type SplitResize } from "./pane-layout";
import { TabActivityContext, type TabActivity } from "./tab-activity";
import {
  canSplit,
  nextRestoreConnection,
  paneDropAction,
  tabId,
  tabPanelId,
  tabPanes,
  type ConnectionStatus,
  type Pane,
  type PaneDropAction,
  type PaneDropZone,
  type ReconnectProgress,
  type SplitOrientation,
  type Tab,
  type TabsState,
  type TerminalEnd,
} from "./tabs";
import { dragData, dragPointer, type WorkspaceDragData } from "./workspace-drag";

interface TabPanelsProps {
  activity: TabActivity;
  broadcast?: Broadcast;
  tabs: Tab[];
  activeId: string | null;
  moving?: boolean;
  /** Show each pane's number (its place in layout order) over the shown tab's panes: the pane number modifiers are held. */
  paneNumbers?: boolean;
  /** Home, drawn for the Home tab (or when no tab is open). `active`: it is the pane shown. */
  renderHome(active: boolean): ReactNode;
  onFocusPane(paneId: string): void;
  onSplitPane(paneId: string, orientation: SplitOrientation): void;
  onClosePane(paneId: string): void;
  onEditHost(host: Host, focus?: HostEditorFocus): void;
  /** Quick connect to an address a Terminal offers (an IP address in its output). */
  onQuickConnect?(target: QuickConnectTarget): void;
  onConnectRestoredPane(paneId: string): void;
  /** A program in the pane set its title (empty string clears it). */
  onTitleChange(paneId: string, title: string): void;
  onRemoteTerminal?(paneId: string, id: TerminalId | null, savedHost: boolean): void;
  /** A remote pane's shell is this Durable Terminal (`undefined`: it ended). */
  onDurableTerminal?(paneId: string, durable: DurableTerminalRef | undefined, ended?: boolean): void;
  onLocalCwd(paneId: string, cwd: string): void;
  /** An SFTP tab's linked browsing was turned on or off (`sftpLinked`). */
  onSftpLinked?(paneId: string, linked: boolean): void;
  /** A remote Terminal entered or left tmux view, or its tmux windows changed (`tmuxView` / `tmuxWindows`). */
  onTmux?(paneId: string, change: TmuxWorkspaceChange): void;
  onStatusChange(paneId: string, status: ConnectionStatus, reconnecting?: ReconnectProgress): void;
  /** A Terminal's shell exited or its Connection was lost for good; the pane may close (`terminalEnded`). */
  onTerminalEnded?(paneId: string, end: TerminalEnd): void;
  onResizeSplit(tabId: string, resize: SplitResize): void;
  /** A pane or a tab was dropped onto a pane of the shown tab; without it panes take no drops. */
  onPaneDrop?(action: PaneDropAction): void;
}

/**
 * Every open tab and pane stays mounted (a Terminal keeps its shell and scrollback while
 * hidden); only the active tab is shown. A tree determines positions. Each pane's content renders
 * in one flat list keyed by pane id and is portalled into a node of its own that its tab's pane
 * frame holds, so neither edits to the tree nor a pane joining another tab (a tab dropped onto a
 * pane) remount it.
 */
export function TabPanels({ tabs, activeId, activity, moving, paneNumbers, broadcast, onPaneDrop, ...paneProps }: TabPanelsProps) {
  const paneNode = usePaneNodes(tabs.flatMap((tab) => tabPanes(tab).map((pane) => pane.id)));
  // Closing the last tab leaves Home, never an empty stage.
  if (tabs.length === 0) return <div className="absolute inset-0">{paneProps.renderHome(true)}</div>;

  const nextConnection = nextRestoreConnection(tabs);
  const state: TabsState = { tabs, activeId };
  return (
    <>
      {tabs.map((tab) => {
        const active = tab.id === activeId;
        return (
          <div
            key={tab.id}
            id={tabPanelId(tab.id)}
            role="tabpanel"
            aria-labelledby={tabId(tab.id)}
            hidden={!active}
            className="absolute inset-0"
          >
            <SplitPanes tab={tab} state={state} active={active && !moving} numbered={active && !moving && paneNumbers === true}
              broadcast={broadcast} paneNode={paneNode} onResizeSplit={paneProps.onResizeSplit}
              onPaneDrop={onPaneDrop} />
          </div>
        );
      })}
      {tabs.flatMap((tab) => {
        const shown = tab.id === activeId && !moving;
        return tabPanes(tab).map((pane) => {
          const focused = pane.id === tab.activePaneId;
          return createPortal(
            <PaneBody tab={tab} pane={pane} focused={focused} activity={activity} broadcast={broadcast}
              active={shown && focused} visible={shown && (!tab.paneMaximized || focused)}
              autoConnect={pane.id === nextConnection} {...paneProps} />,
            paneNode(pane.id),
            pane.id,
          );
        });
      })}
    </>
  );
}

/** One detached node per open pane, created on first use and forgotten once its pane closes. */
function usePaneNodes(paneIds: string[]): (paneId: string) => HTMLDivElement {
  const [nodes] = useState(() => new Map<string, HTMLDivElement>());
  const open = paneIds.join(" ");
  useEffect(() => {
    const ids = new Set(open.split(" "));
    for (const id of nodes.keys()) if (!ids.has(id)) nodes.delete(id);
  }, [nodes, open]);
  return (paneId) => {
    let node = nodes.get(paneId);
    if (!node) {
      node = document.createElement("div");
      node.className = "h-full w-full";
      nodes.set(paneId, node);
    }
    return node;
  };
}

type PaneCallbacks = Omit<TabPanelsProps, "activity" | "broadcast" | "tabs" | "activeId" | "onResizeSplit" | "paneNumbers" | "moving" | "onPaneDrop">;

/** A pane's content with what it reads of its tab; focusing or pressing in it focuses the pane. */
function PaneBody({ tab, pane, focused, activity, broadcast, active, visible, autoConnect, ...callbacks }: {
  tab: Tab;
  pane: Pane;
  focused: boolean;
  activity: TabActivity;
  broadcast?: Broadcast;
  active: boolean;
  visible: boolean;
  autoConnect: boolean;
} & PaneCallbacks) {
  const focus = (event: SyntheticEvent<HTMLDivElement>) => {
    // A startup sign-in dialog can belong to a pane in a different tab.
    if (!focused && event.target instanceof Node && event.currentTarget.contains(event.target)) callbacks.onFocusPane(pane.id);
  };
  return (
    <div data-pane-content className="h-full w-full" onFocusCapture={focus} onPointerDown={focus}>
      <TabActivityContext.Provider value={{ activity, tabId: tab.id }}>
        {/* Nothing types into a tmux pane for the app: no Broadcast, Snippets or Timed send. */}
        <BroadcastPaneContext.Provider value={broadcast && pane.kind !== "tmux-pane" ? { broadcast, tabId: tab.id, paneId: pane.id } : undefined}>
          <TerminalPaneMenuContext.Provider value={{
            hostId: pane.kind === "remote-terminal" ? pane.host.id : undefined,
            host: pane.kind === "remote-terminal" ? pane.host : undefined,
            split: canSplit(tab, pane.id) ? (orientation) => callbacks.onSplitPane(pane.id, orientation) : undefined,
            quickConnect: callbacks.onQuickConnect,
          }}>
            <PaneContent pane={pane} active={active} visible={visible} autoConnect={autoConnect} {...callbacks} />
          </TerminalPaneMenuContext.Provider>
        </BroadcastPaneContext.Provider>
      </TabActivityContext.Provider>
    </div>
  );
}

/** Where a drag over the shown tab would land, and what dropping there does. */
interface PaneDropTarget {
  paneId: string;
  zone: PaneDropZone;
  action: PaneDropAction;
}

function SplitPanes({ broadcast, tab, state, active, numbered, paneNode, onResizeSplit, onPaneDrop }: {
  tab: Tab;
  state: TabsState;
  active: boolean;
  numbered: boolean;
  broadcast?: Broadcast;
  paneNode(paneId: string): HTMLDivElement;
  onResizeSplit: TabPanelsProps["onResizeSplit"];
  onPaneDrop: TabPanelsProps["onPaneDrop"];
}) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<{ id: string; fraction: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [target, setTarget] = useState<PaneDropTarget | null>(null);
  const maximized = tab.paneMaximized;
  const saved = positionPanes(tab.layout);
  const previewDivider = !maximized && preview && saved.dividers.find((divider) => divider.id === preview.id);
  // The drag ends when its divider disappears.
  if (preview && !previewDivider) setPreview(null);
  const { panes, dividers } = preview && previewDivider
    ? positionPanes(resizePaneLayout(tab.layout, { ...previewDivider, fraction: preview.fraction }))
    : saved;
  const split = panes.length > 1;

  const targetOf = (event: DragMoveEvent): PaneDropTarget | null => {
    const source = dragData(event.active);
    const over = dragData(event.over);
    if (!active || !onPaneDrop || !source || over?.type !== "pane") return null;
    const zone = paneDropZone(event.over!.rect, dragPointer(event), source.type === "pane");
    const action = paneDropAction(state, source, over.paneId, zone);
    return action ? { paneId: over.paneId, zone, action } : null;
  };
  const show = (event: DragMoveEvent) => {
    const next = targetOf(event);
    setTarget((current) => current?.paneId === next?.paneId && current?.zone === next?.zone ? current : next);
  };
  const reset = () => {
    setDragging(false);
    setTarget(null);
  };
  useDndMonitor({
    onDragStart: () => setDragging(active && onPaneDrop !== undefined),
    onDragMove: show,
    onDragOver: show,
    onDragEnd: (event) => {
      const drop = targetOf(event);
      reset();
      if (drop) onPaneDrop?.(drop.action);
    },
    onDragCancel: reset,
  });
  const targetBounds = target && panes.find(({ pane }) => pane.id === target.paneId)?.bounds;
  // tmux's client takes the size of the tmux window's tab shown.
  const tmuxArea = useTmuxArea(active ? tab.tmux : undefined);

  return (
    <div ref={tmuxArea} className="absolute inset-0 overflow-hidden">
      {panes.map(({ pane, bounds }, index) => {
        const focused = pane.id === tab.activePaneId;
        const shown = active && (!maximized || focused);
        return (
          <PaneFrame
            key={pane.id}
            paneId={pane.id}
            droppable={shown && onPaneDrop !== undefined}
            label={split ? t("tabs.pane", { index: index + 1, count: panes.length }) : undefined}
            hidden={maximized && !focused}
            style={paneStyle(maximized && focused ? { left: 0, top: 0, width: 1, height: 1 } : bounds)}
            className={cn(split && !focused && "opacity-70")}
          >
            <div
              data-pane-slot
              className="absolute inset-0"
              ref={(slot) => {
                const node = slot && paneNode(pane.id);
                if (node && node.parentNode !== slot) slot.append(node);
              }}
            />
            {broadcast && <BroadcastMarker broadcast={broadcast} paneId={pane.id} />}
            {/* A Terminal canvas can paint over the pane's inset shadow. Draw the focus ring on top. */}
            {split && focused && !maximized && (
              <span aria-hidden data-pane-focus className="ring-primary/50 pointer-events-none absolute inset-0 z-10 ring-1 ring-inset" />
            )}
            {/* `positionPanes` lists panes in layout order, the order pane number shortcuts count in. */}
            {split && numbered && !maximized && (
              <span
                aria-hidden
                data-pane-number
                className="bg-primary text-primary-foreground shadow-overlay pointer-events-none absolute top-1/2 left-1/2 z-20 grid size-10 -translate-x-1/2 -translate-y-1/2 place-content-center rounded-md text-lg font-semibold tabular-nums"
              >{index + 1}</span>
            )}
            {split && !maximized && active && onPaneDrop && <PaneHandle paneId={pane.id} />}
          </PaneFrame>
        );
      })}
      {!maximized && dividers.map((divider) => (
        <PaneDivider
          key={divider.id}
          divider={divider}
          onPreview={(fraction) => setPreview(fraction === null ? null : { id: divider.id, fraction })}
          onResize={(resize) => onResizeSplit(tab.id, resize)}
        />
      ))}
      {/* While something is dragged, keep the Terminals (and programs reading the mouse) from seeing the pointer. */}
      {dragging && <div aria-hidden data-pane-drag-shield className="absolute inset-0 z-30" />}
      {target && targetBounds && (
        <span
          aria-hidden
          data-pane-drop={target.zone}
          style={paneStyle(dropPreviewBounds(maximized ? { left: 0, top: 0, width: 1, height: 1 } : targetBounds, target.zone))}
          className="border-primary bg-primary/15 shadow-panel pointer-events-none absolute z-40 rounded-md border"
        />
      )}
    </div>
  );
}

/** A pane in its tab: where its content node is held, and a drop target while shown. */
function PaneFrame({ paneId, droppable, label, hidden, style, className, children }: {
  paneId: string;
  droppable: boolean;
  label: string | undefined;
  hidden: boolean | undefined;
  style: CSSProperties;
  className: string | false | undefined;
  children: ReactNode;
}) {
  const { setNodeRef } = useDroppable({
    id: `pane:${paneId}`,
    data: { type: "pane", paneId } satisfies WorkspaceDragData,
    disabled: !droppable,
  });
  return (
    <div
      ref={setNodeRef}
      id={`pane-${paneId}`}
      role={label ? "group" : undefined}
      aria-label={label}
      hidden={hidden}
      style={style}
      className={cn("group/pane absolute overflow-hidden transition-opacity", className)}
    >
      {children}
    </div>
  );
}

/**
 * The grip a pane is dragged by, at the middle of its top edge while pointed at: drags start here,
 * never in the Terminal, whose mouse belongs to the program when it reports the mouse.
 */
function PaneHandle({ paneId }: { paneId: string }) {
  const { t } = useTranslation();
  const { setNodeRef, listeners, isDragging } = useDraggable({
    id: `pane-handle:${paneId}`,
    data: { type: "pane", paneId } satisfies WorkspaceDragData,
  });
  return (
    <div ref={setNodeRef} {...listeners} className="absolute top-1 left-1/2 z-20 -translate-x-1/2">
      <IconButton
        label={t("tabs.movePane")}
        data-pane-handle
        className={cn(
          "bg-background/85 h-4 w-8 cursor-grab rounded-sm border opacity-0 group-hover/pane:opacity-100 focus-visible:opacity-100",
          isDragging && "cursor-grabbing opacity-100",
        )}
      >
        <GripHorizontal />
      </IconButton>
    </div>
  );
}

/** The part of a pane's bounds a drop in `zone` would fill. */
function dropPreviewBounds(bounds: PaneBounds, zone: PaneDropZone): PaneBounds {
  const { left, top, width, height } = bounds;
  switch (zone) {
    case "left": return { left, top, width: width / 2, height };
    case "right": return { left: left + width / 2, top, width: width / 2, height };
    case "up": return { left, top, width, height: height / 2 };
    case "down": return { left, top: top + height / 2, width, height: height / 2 };
    case "center": return bounds;
  }
}

function BroadcastMarker({ broadcast, paneId }: { broadcast: Broadcast; paneId: string }) {
  const receives = useStore(broadcast.store, (snapshot) => isBroadcastRecipient(snapshot, paneId));
  const left = useStore(broadcast.store, (snapshot) => leftBroadcast(snapshot, paneId));
  const group = useStore(broadcast.store, (snapshot) => broadcastGroupOf(snapshot, paneId)?.name);
  const { t } = useTranslation();
  const tag = group !== undefined && (
    <span
      data-broadcast-group
      title={t("broadcast.groups.member", { name: group })}
      className={cn(
        "bg-background/85 pointer-events-none absolute right-2 bottom-1 z-10 max-w-[calc(100%-1rem)] truncate rounded-sm border px-1.5 text-xs",
        receives ? "border-warning text-warning" : "text-muted-foreground",
      )}
    >{group}</span>
  );
  if (left) {
    return (
      <>
        <div role="status" className="bg-popover text-popover-foreground shadow-overlay absolute top-2 right-3 z-10 flex max-w-[calc(100%-1.5rem)] items-center gap-2 rounded-lg border py-1 pr-1 pl-2.5 text-xs">
          <Radio aria-hidden className="text-warning size-3.5 shrink-0" />
          <span className="truncate">{t("broadcast.left")}</span>
          <Button type="button" size="xs" variant="outline" onClick={() => broadcast.rejoin(paneId)}>{t("broadcast.rejoin")}</Button>
        </div>
        {tag}
      </>
    );
  }
  return (
    <>
      {receives && (
        <span
          data-broadcast-recipient
          className="border-warning pointer-events-none absolute inset-0.5 z-10 border border-dashed"
        >
          <span className="sr-only">{t("broadcast.recipient")}</span>
        </span>
      )}
      {tag}
    </>
  );
}

function paneStyle({ left, top, width, height }: PaneBounds): CSSProperties {
  return { left: `${left * 100}%`, top: `${top * 100}%`, width: `${width * 100}%`, height: `${height * 100}%` };
}

function PaneContent({
  pane,
  active,
  visible,
  autoConnect,
  onConnectRestoredPane,
  onTitleChange,
  onLocalCwd,
  onSftpLinked,
  onStatusChange,
  onTerminalEnded,
  onRemoteTerminal,
  onDurableTerminal,
  onTmux,
  onClosePane,
  onEditHost,
  renderHome,
}: { pane: Pane; active: boolean; visible: boolean; autoConnect: boolean } & PaneCallbacks) {
  if (pane.restoreConnection && !autoConnect && (pane.kind === "remote-terminal" || pane.kind === "sftp")) {
    return <RestoredConnection
      host={pane.host.name}
      onConnect={pane.restoreConnection === "manual" ? () => onConnectRestoredPane(pane.id) : undefined}
    />;
  }

  switch (pane.kind) {
    case "home":
      return renderHome(active);
    case "local-terminal":
      return (
        <LocalTerminalView
          active={active}
          visible={visible}
          initialCwd={pane.cwd}
          shellId={pane.shellId}
          onTitleChange={(title) => onTitleChange(pane.id, title)}
          onCwd={(cwd) => onLocalCwd(pane.id, cwd)}
          onExit={(code) => onTerminalEnded?.(pane.id, { type: "exit", code })}
        />
      );
    case "remote-terminal":
      return (
        <RemoteTerminalView
          paneId={pane.id}
          host={pane.host}
          initialCwd={pane.initialCwd}
          expectedTarget={pane.expectedTarget}
          durable={pane.durable}
          tmuxSession={pane.tmuxSession}
          savedHostTerminal={pane.savedHostTerminal}
          onClose={() => onClosePane(pane.id)}
          onEditHost={(host = pane.host, focus) => onEditHost(host, focus)}
          active={active}
          visible={visible}
          showPrompts={active || autoConnect}
          onTitleChange={(title) => onTitleChange(pane.id, title)}
          onStatusChange={(status, reconnecting) => onStatusChange(pane.id, status, reconnecting)}
          onEnded={(end) => onTerminalEnded?.(pane.id, end)}
          onDurable={(durable, ended) => onDurableTerminal?.(pane.id, durable, ended)}
          onTmux={(change) => onTmux?.(pane.id, change)}
          onCwd={(path) => terminalCwds.report(pane.id, path)}
          onTerminal={(id, savedHost) => {
            terminalCwds.attach(pane.id, id);
            onRemoteTerminal?.(pane.id, id, savedHost);
          }}
        />
      );
    case "sftp":
      return <SftpWorkspace id={pane.id} host={pane.host} active={active} showPrompts={active || autoConnect} linked={pane.linked}
        onStatusChange={onStatusChange} onLinkedChange={(linked) => onSftpLinked?.(pane.id, linked)} />;
    case "settings":
      return <SettingsPage />;
    case "transfers":
      return <GlobalTransfersPane visible={active} />;
    case "port-forwards":
      return <PortForwardsPanel host={pane.host} active={active} visible={visible} />;
    case "tmux-pane":
      return <TmuxPaneView pane={pane} active={active} visible={visible} />;
  }
}

function RestoredConnection({ host, onConnect }: { host: string; onConnect?: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="grid h-full place-content-center justify-items-center gap-3 overflow-auto p-4 text-center">
      <p className="text-muted-foreground text-sm" role="status">
        {t(onConnect ? "connect.restored.disconnected" : "connect.restored.waiting", { host })}
      </p>
      {onConnect && <Button variant="outline" size="sm" onClick={onConnect}>{t("connect.restored.connect")}</Button>}
    </div>
  );
}
