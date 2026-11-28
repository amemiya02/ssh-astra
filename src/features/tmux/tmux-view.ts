import { OUTPUT_ACK_BATCH } from "@/features/terminal/output-acks";
import { coalesceResizes } from "@/features/terminal/terminal-resize";
import type { TmuxPaneChrome, TmuxWindow } from "@/features/workspace/tabs";
import type { TerminalSize, TmuxAction, TmuxNotification, TmuxReply, TmuxSessionRef } from "@/lib/ipc/terminal";
import { paneCounts, parseTmuxLayout, tmuxLayoutPanes, type TmuxLayout } from "./tmux-layout";

/** What tmux view asks of the Terminal tmux runs in. */
export interface TmuxViewApi {
  /** Sends one tmux command line; resolves with tmux's reply. */
  command(command: string): Promise<TmuxReply>;
  /** Does one of the app's actions in tmux (`terminal_tmux_action`); resolves with tmux's reply. */
  act(action: TmuxAction): Promise<TmuxReply>;
  /** Acknowledges written pane output (`terminal_output_ack`), as a Terminal's screen does. */
  acknowledge(bytes: number): void;
  /** Fetches a pane's history (`terminal_tmux_history`): it comes to `history`; resolves once it was sent. */
  history(pane: number): Promise<void>;
}

/**
 * What tmux view tells the workspace: its windows (`tmuxWindows`), tmux's current window when it
 * changed, and what each pane needs besides its cells once a pane screen could be measured.
 */
export interface TmuxWindowsChange {
  windows: TmuxWindow[];
  current?: number;
  chrome?: TmuxPaneChrome;
}

/**
 * A Terminal's tmux view as the workspace sees it: entered or left (`resumable` when the Connection
 * dropped), its windows changed, or the session it shows (`undefined`: it could not come back).
 */
export type TmuxWorkspaceChange =
  | { type: "view"; active: boolean; resumable?: boolean }
  | { type: "session"; session: TmuxSessionRef | undefined }
  | ({ type: "windows" } & TmuxWindowsChange);

/** Where a tmux pane's output is drawn: its xterm. `done` runs once `data` is written. */
export interface TmuxPaneScreen {
  write(data: Uint8Array, done: () => void): void;
  /**
   * Draws the pane's history, which starts with a full reset, after what was written before; quietly,
   * as a restored screen (no bells, notifications or clipboard writes).
   */
  restore(data: Uint8Array, done: () => void): void;
  /** Its cell size and what its pane spends besides cells (padding, scrollbar), in px; `undefined` before it is drawn. */
  metrics?(): TmuxPaneMetrics | undefined;
}

export interface TmuxPaneMetrics {
  cellWidth: number;
  cellHeight: number;
  chromeWidth: number;
  chromeHeight: number;
}

/** A tab's size in px. */
export interface TmuxArea {
  width: number;
  height: number;
}

/**
 * The size of tmux's client for a tab of `area` showing `layout`: what fits once each pane's
 * chrome is taken out, plus the borders tmux draws between panes (the app draws none). It depends
 * on the panes across and down, never on their sizes, so tmux's answer cannot make it change again.
 */
export function tmuxClientSize(area: TmuxArea, metrics: TmuxPaneMetrics, layout: TmuxLayout): TerminalSize {
  const { across, down } = paneCounts(layout);
  return {
    cols: Math.max(across, Math.floor((area.width - across * metrics.chromeWidth) / metrics.cellWidth) + across - 1),
    rows: Math.max(down, Math.floor((area.height - down * metrics.chromeHeight) / metrics.cellHeight) + down - 1),
  };
}

/** A pane's output kept while no screen shows it yet; older output beyond this is dropped. */
export const PENDING_PANE_OUTPUT = 256 * 1024;
/** Bytes typed into a pane per tmux command (each byte is three characters of the command). */
export const SEND_KEYS_CHUNK = 512;

/**
 * Lists the windows of the attached session, one per line: id, active, active pane, layout, the
 * layout shown while a pane is zoomed (empty from a tmux that does not know it), name.
 */
export const LIST_WINDOWS = "list-windows -F \"#{window_id} #{window_active} #{pane_id} #{window_layout} #{window_visible_layout} #{window_name}\"";

interface WindowState {
  name: string;
  layout: TmuxLayout;
  activePane?: number;
}

interface PaneOutput {
  screen?: TmuxPaneScreen;
  /** Its history, while no screen shows the pane (output before it is in it). */
  history?: Uint8Array;
  pending: Uint8Array[];
  pendingBytes: number;
}

/**
 * One Terminal's tmux view: keeps tmux's windows as tmux reports them (listed on start and when the
 * attached session or its windows change, otherwise from notifications) and tells `update` each
 * change; fetches each pane's history once, the first time a window lists it, one pane at a time;
 * routes each pane's history and output to its screen, acknowledging them once written (or at once
 * while no screen shows the pane, so a pane nobody looks at never holds the Host back); types into
 * panes.
 */
export function createTmuxView(api: TmuxViewApi, update: (change: TmuxWindowsChange) => void) {
  const windows = new Map<number, WindowState>();
  const panes = new Map<number, PaneOutput>();
  let closed = false;
  let unacknowledged = 0;
  /** The shown tmux window and its tab's size, from `area`. */
  let shown: { window: number; area: TmuxArea } | undefined;
  let metrics: TmuxPaneMetrics | undefined;
  let sizing = false;
  const resizes = coalesceResizes((_, size) => api.act({ type: "refreshClient", ...size }));
  /** Panes whose history was asked for, and those still to ask for, in order. */
  const fetched = new Set<number>();
  const toFetch: number[] = [];
  let fetching = false;

  const fetchNext = () => {
    if (closed || fetching) return;
    const pane = toFetch.shift();
    if (pane === undefined) return;
    fetching = true;
    void api.history(pane).catch(() => undefined).finally(() => {
      fetching = false;
      fetchNext();
    });
  };

  /** Asks for the history of the panes no window listed before. */
  const fetchNewPanes = () => {
    for (const { layout } of windows.values()) {
      for (const { pane } of tmuxLayoutPanes(layout)) {
        if (fetched.has(pane)) continue;
        fetched.add(pane);
        toFetch.push(pane);
      }
    }
    fetchNext();
  };

  /** The client size for the shown window, sent once a pane has been measured. */
  const resize = () => {
    const layout = shown && windows.get(shown.window)?.layout;
    if (closed || !shown || !metrics || !layout) return;
    const size = tmuxClientSize(shown.area, metrics, layout);
    if (sizing) resizes.request(size);
    else {
      sizing = true;
      resizes.attach(0, size);
    }
  };

  const acknowledge = (bytes: number, all = false) => {
    unacknowledged += bytes;
    if (unacknowledged === 0 || (!all && unacknowledged < OUTPUT_ACK_BATCH)) return;
    const sent = unacknowledged;
    unacknowledged = 0;
    api.acknowledge(sent);
  };

  const publish = (current?: number) => {
    if (closed) return;
    update({
      windows: [...windows].map(([id, { name, layout, activePane }]) => ({ id, name, layout, activePane })),
      ...(current === undefined ? {} : { current }),
      ...(metrics ? { chrome: { cols: metrics.chromeWidth / metrics.cellWidth, rows: metrics.chromeHeight / metrics.cellHeight } } : {}),
    });
    // A split or a closed pane changes what the shown window's panes need.
    resize();
    fetchNewPanes();
  };

  /** Reads a drawn pane's metrics again; a change re-proportions the tabs and resizes tmux's client. */
  const measure = () => {
    if (closed) return;
    const measured = [...panes.values()].map((output) => output.screen?.metrics?.()).find(Boolean);
    if (!measured || (metrics && Object.entries(measured).every(([key, value]) => metrics![key as keyof TmuxPaneMetrics] === value))) return;
    metrics = measured;
    publish();
  };

  /** Lists every window again; `showCurrent`: tmux's current window becomes the one shown. */
  const refresh = (showCurrent: boolean) => {
    void api.command(LIST_WINDOWS).then((reply) => {
      if (closed || !reply.ok) return;
      let current: number | undefined;
      const listed = reply.lines.flatMap((line): [number, WindowState][] => {
        const [id, active, pane, layout, visible, ...name] = line.split(" ");
        // A zoomed window shows its zoomed pane alone, at the window's size.
        const shown = visible || layout;
        const parsed = shown === undefined ? undefined : parseTmuxLayout(shown);
        const window = id?.startsWith("@") ? Number(id.slice(1)) : NaN;
        if (!parsed || !Number.isInteger(window)) return [];
        if (active === "1") current = window;
        const activePane = pane?.startsWith("%") ? Number(pane.slice(1)) : undefined;
        return [[window, { name: name.join(" "), layout: parsed, activePane }]];
      });
      windows.clear();
      for (const [id, window] of listed) windows.set(id, window);
      forgetPanes();
      publish(showCurrent ? current : undefined);
    }, () => undefined);
  };

  /** Output kept for panes no window has any more. */
  const forgetPanes = () => {
    const shown = new Set([...windows.values()].flatMap(({ layout }) => tmuxLayoutPanes(layout).map(({ pane }) => pane)));
    for (const [pane, output] of panes) if (!output.screen && !shown.has(pane)) panes.delete(pane);
  };

  const paneOutput = (pane: number) => {
    let output = panes.get(pane);
    if (!output) panes.set(pane, output = { pending: [], pendingBytes: 0 });
    return output;
  };

  return {
    /** The Terminal entered tmux view: list tmux's windows and show its current one. */
    start() {
      refresh(true);
    },

    notification(notification: TmuxNotification) {
      if (closed) return;
      switch (notification.type) {
        case "sessionChanged":
          return refresh(true);
        case "windowAdd":
          return refresh(false);
        // A window killed leaves the session before it closes, so tmux reports it as unlinked.
        case "windowClose":
        case "unlinkedWindowClose":
          if (windows.delete(notification.window)) {
            forgetPanes();
            publish();
          }
          return;
        case "windowRenamed": {
          const window = windows.get(notification.window);
          if (window) {
            window.name = notification.name;
            publish();
          }
          return;
        }
        case "layoutChange": {
          const window = windows.get(notification.window);
          const layout = parseTmuxLayout(notification.visibleLayout || notification.layout);
          if (!window) return refresh(false);
          if (!layout) return;
          window.layout = layout;
          forgetPanes();
          return publish();
        }
        case "windowPaneChanged": {
          const window = windows.get(notification.window);
          if (window) {
            window.activePane = notification.pane;
            publish();
          }
          return;
        }
        case "sessionWindowChanged":
          if (windows.has(notification.window)) publish(notification.window);
          return;
      }
    },

    /** What draws a pane as tmux holds it: it replaces what the pane showed. */
    history(pane: number, data: Uint8Array) {
      if (closed) return;
      const output = paneOutput(pane);
      if (output.screen) {
        output.screen.restore(data, () => acknowledge(data.byteLength));
        return;
      }
      output.history = data;
      output.pending = [];
      output.pendingBytes = 0;
      acknowledge(data.byteLength);
    },

    /** What a pane printed. */
    output(pane: number, data: Uint8Array) {
      if (closed) return;
      const output = paneOutput(pane);
      if (output.screen) {
        output.screen.write(data, () => acknowledge(data.byteLength));
        return;
      }
      output.pending.push(data);
      output.pendingBytes += data.byteLength;
      while (output.pendingBytes > PENDING_PANE_OUTPUT && output.pending.length > 1) {
        output.pendingBytes -= output.pending.shift()!.byteLength;
      }
      acknowledge(data.byteLength);
    },

    /** Shows a pane's output on `screen` from now on, after what it printed before. Returns the detach. */
    attach(pane: number, screen: TmuxPaneScreen): () => void {
      const output = paneOutput(pane);
      output.screen = screen;
      if (output.history) screen.restore(output.history, () => undefined);
      output.history = undefined;
      for (const data of output.pending) screen.write(data, () => undefined);
      output.pending = [];
      output.pendingBytes = 0;
      measure();
      return () => {
        if (panes.get(pane)?.screen === screen) panes.delete(pane);
      };
    },

    /** Types `data` into a pane, byte for byte (`send-keys -H`). */
    type(pane: number, data: string) {
      if (closed) return;
      const bytes = new TextEncoder().encode(data);
      for (let at = 0; at < bytes.length; at += SEND_KEYS_CHUNK) {
        const hex = [...bytes.subarray(at, at + SEND_KEYS_CHUNK)].map((byte) => byte.toString(16).padStart(2, "0")).join(" ");
        void api.command(`send-keys -t %${pane} -H ${hex}`).catch(() => undefined);
      }
    },

    /** A pane screen was drawn, or its font changed: measure it again. */
    measure,

    /** The tab of tmux window `window` is shown and `area` big: tmux's client gets that size. */
    area(window: number, area: TmuxArea) {
      if (area.width <= 0 || area.height <= 0) return;
      shown = { window, area };
      resize();
    },

    /**
     * Does the app's actions in tmux, in order; resolves with what tmux said when it refused one
     * (`undefined` when it did them all). tmux's notifications then bring the change to the tabs.
     */
    async run(actions: readonly TmuxAction[]): Promise<string | undefined> {
      if (closed) return undefined;
      const replies = await Promise.all(actions.map((action) => api.act(action)));
      const refused = replies.find((reply) => !reply.ok);
      return refused && (refused.lines.join(" ").trim() || "error");
    },

    /** tmux view ended: nothing more is shown, listed or typed, and what was written is acknowledged. */
    close() {
      closed = true;
      toFetch.length = 0;
      resizes.detach();
      windows.clear();
      panes.clear();
      acknowledge(0, true);
    },
  };
}

export type TmuxView = ReturnType<typeof createTmuxView>;

const views = new Map<string, TmuxView>();

/** The tmux view of each remote Terminal pane in tmux view, by that pane's id. */
export const tmuxViews = {
  open(paneId: string, view: TmuxView) {
    views.get(paneId)?.close();
    views.set(paneId, view);
  },
  get: (paneId: string) => views.get(paneId),
  close(paneId: string) {
    views.get(paneId)?.close();
    views.delete(paneId);
  },
};
