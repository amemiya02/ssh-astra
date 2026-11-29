import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { connectPromptChannel } from "./connect";
import { decodeTerminalMessage, type TerminalEvent, type TerminalId, type TerminalMessage } from "./terminal";
import type { HostId } from "./hosts";

/** Opens a separate Window with its own workspace. */
export function newWindow(): Promise<void> {
  return invoke("window_new");
}

/** Closes or hides this Window, or signals that the app would quit. */
export function tryCloseWindow(): Promise<boolean> {
  return invoke("window_try_close");
}

/** The one Window responsible for startup Hosts gets the layouts of all restored Windows. */
export function startupWorkspaces(): Promise<unknown[] | null> {
  return invoke("window_startup_workspaces");
}

export function quitApplication(): Promise<void> {
  return invoke("quit_application");
}

export function windowSettingsSaved(): Promise<void> {
  return invoke("window_settings_saved");
}

interface TrayLabels {
  showWindow: string;
  recentHosts: string;
  runningForwards: string;
  quit: string;
}

export function updateTray(labels: TrayLabels, recentHosts: HostId[]): Promise<void> {
  return invoke("tray_update", { labels, recentHosts });
}

/** The app-wide count of live SSH transports, including background transfers and other Windows. */
export function countLiveConnections(): Promise<number> {
  return invoke("quit_live_connection_count");
}

/** Terminals open in every Window, local and remote. */
export function countOpenTerminals(): Promise<number> {
  return invoke<number>("quit_open_terminal_count");
}

export function localizeQuitMenu(file: string, quit: string): Promise<void> {
  return invoke("quit_menu_localize", { file, quit });
}

interface MacosMenuItem {
  id: string;
  title: string;
  enabled: boolean;
  accelerator?: string;
}

interface MacosMenuSpec {
  labels: Record<string, string>;
  application: MacosMenuItem[];
  file: MacosMenuItem[];
  view: MacosMenuItem[];
  help: MacosMenuItem[];
}

export function setMacosMenu(spec: MacosMenuSpec): Promise<void> {
  return invoke("macos_menu_set", { spec });
}

/** `into` names an open Window that takes the tab; without it a new Window opens for it. */
export function prepareTabMove(token: string, terminals: TerminalId[], temporaryHosts: HostId[], into?: string): Promise<void> {
  return invoke("window_prepare_tab_move", { token, terminals, temporaryHosts, into: into ?? null });
}

/**
 * A tab dropped outside its Window: the pointer (`x`, `y`) and where the drag started
 * (`grabX`, `grabY`), in this Window's client coordinates.
 */
export interface TabDrop {
  x: number;
  y: number;
  grabX: number;
  grabY: number;
}

/** A new Window opened for a dropped tab (`drop`) appears under the pointer, this Window's size. */
export function openTabMove(token: string, payload: object, drop?: TabDrop): Promise<void> {
  return invoke("window_open_tab_move", { token, payload, drop: drop ?? null });
}

/** What is under a point outside this Window: still this Window (its frame), another Window, or the desktop. */
export type TabDropTarget = { type: "inside" } | { type: "window"; label: string } | { type: "desktop" };

export function tabDropTarget(x: number, y: number): Promise<TabDropTarget> {
  return invoke("window_tab_drop_target", { x, y });
}

/**
 * Calls `onIncoming` when another Window moves a tab into this open one (read it with
 * `readIncomingTabMove`), and `onFailed` when that move fails before it completes.
 * Does nothing outside the app. Returns the unsubscribe.
 */
export function onTabMovesIn(onIncoming: () => void, onFailed: () => void): () => void {
  if (!isTauri()) return () => {};
  const window = getCurrentWebviewWindow();
  const subscriptions = [window.listen("tab-move-incoming", onIncoming), window.listen("tab-move-failed", onFailed)];
  return () => subscriptions.forEach((subscription) => void subscription.then((unlisten) => unlisten(), () => undefined));
}

export function cancelTabMove(token: string): Promise<void> {
  return invoke("window_cancel_tab_move", { token });
}

export function readIncomingTabMove<T extends object>(): Promise<T | null> {
  return invoke("window_incoming_tab_move");
}

export function completeTabMove(): Promise<void> {
  return invoke("window_complete_tab_move");
}

/**
 * Receives a moved Terminal's events in this Window once the move completes,
 * starting with its output from `offset`: the output offset the moved screen shows.
 */
export function stageMovedTerminal(
  id: TerminalId,
  offset: number,
  onEvent: (event: TerminalEvent) => void,
  onPrompt?: ReturnType<typeof connectPromptChannel>,
): Promise<void> {
  const events = new Channel<TerminalMessage>((message) => onEvent(decodeTerminalMessage(message)));
  return invoke("window_stage_moved_terminal", { id, offset, events, onPrompt });
}

/**
 * Calls `listener` when this Window comes back to the front (regains focus) or enters or leaves full
 * screen. Does nothing outside the app. Returns the unsubscribe.
 */
export function onWindowReturn(listener: () => void): () => void {
  if (!isTauri()) return () => {};
  const window = getCurrentWebviewWindow();
  let fullscreen: boolean | undefined;
  const readFullscreen = () => window.isFullscreen().then((value) => {
    if (fullscreen !== undefined && value !== fullscreen) listener();
    fullscreen = value;
  }, () => undefined);
  void readFullscreen();
  const subscriptions = [
    window.onResized(() => void readFullscreen()),
    window.onFocusChanged(({ payload: focused }) => { if (focused) listener(); }),
  ];
  return () => subscriptions.forEach((subscription) => void subscription.then((unlisten) => unlisten(), () => undefined));
}
