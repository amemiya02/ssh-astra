import { afterEach, describe, expect, it, vi } from "vitest";
import { OUTPUT_ACK_BATCH } from "@/features/terminal/output-acks";
import { tabPanes, tabsReducer, type TabsState } from "@/features/workspace/tabs";
import type { TmuxAction, TmuxReply } from "@/lib/ipc/terminal";
import { RESIZE_SEND_MS } from "@/features/terminal/terminal-resize";
import { parseTmuxLayout } from "./tmux-layout";
import { createTmuxView, LIST_WINDOWS, PENDING_PANE_OUTPUT, tmuxClientSize, type TmuxPaneMetrics, type TmuxWindowsChange } from "./tmux-view";

/** A fake tmux: replies to `list-windows` with `listing`, records every command. */
function fakeTmux(listing: string[], refuse?: (action: TmuxAction) => string | undefined) {
  const commands: string[] = [];
  const actions: TmuxAction[] = [];
  const acknowledged: number[] = [];
  const changes: TmuxWindowsChange[] = [];
  const fetched: number[] = [];
  const fetches: (() => void)[] = [];
  const view = createTmuxView({
    history(pane) {
      fetched.push(pane);
      return new Promise<void>((resolve) => fetches.push(resolve));
    },
    command(command) {
      commands.push(command);
      return Promise.resolve<TmuxReply>(command === LIST_WINDOWS ? { ok: true, lines: listing } : { ok: true, lines: [] });
    },
    act(action) {
      actions.push(action);
      const refused = refuse?.(action);
      return Promise.resolve<TmuxReply>(refused === undefined ? { ok: true, lines: [] } : { ok: false, lines: [refused] });
    },
    acknowledge: (bytes) => acknowledged.push(bytes),
  }, (change) => changes.push(change));
  /** Lets the oldest history fetch finish. */
  const fetchDone = async () => {
    fetches.shift()?.();
    await settle();
  };
  return { view, commands, actions, acknowledged, changes, fetched, fetchDone, last: () => changes.at(-1) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const bytes = (count: number) => new Uint8Array(count);

describe("tmux view", () => {
  it("lists tmux's windows on entering and shows its current one", async () => {
    const tmux = fakeTmux(["@1 0 %1 b25d,80x24,0,0,1  bash", "@4 1 %6 c0de,80x24,0,0{40x24,0,0,5,39x24,41,0,6} c0de,80x24,0,0{40x24,0,0,5,39x24,41,0,6} vim main.rs"]);
    tmux.view.start();
    await settle();

    expect(tmux.last()).toMatchObject({
      current: 4,
      windows: [
        { id: 1, name: "bash", activePane: 1, layout: { type: "pane", pane: 1 } },
        { id: 4, name: "vim main.rs", activePane: 6, layout: { type: "split", orientation: "horizontal" } },
      ],
    });
  });

  it("follows tmux: a new window is listed again, a split, rename, focus or close comes from its notification", async () => {
    const tmux = fakeTmux(["@1 1 %1 b25d,80x24,0,0,1 b25d,80x24,0,0,1 bash"]);
    tmux.view.start();
    await settle();

    tmux.view.notification({ type: "layoutChange", window: 1, layout: "c0de,80x24,0,0[80x12,0,0,1,80x11,0,13,2]", visibleLayout: null, flags: "*" });
    expect(tmux.last()!.windows[0]!.layout).toMatchObject({ type: "split", orientation: "vertical" });
    expect(tmux.last()!.current).toBeUndefined();
    tmux.view.notification({ type: "windowPaneChanged", window: 1, pane: 2 });
    tmux.view.notification({ type: "windowRenamed", window: 1, name: "top" });
    expect(tmux.last()!.windows[0]).toMatchObject({ name: "top", activePane: 2 });
    // Zoomed in tmux: the zoomed pane alone, at the window's size.
    tmux.view.notification({ type: "layoutChange", window: 1, layout: "c0de,80x24,0,0[80x12,0,0,1,80x11,0,13,2]", visibleLayout: "b25d,80x24,0,0,2", flags: "*Z" });
    expect(tmux.last()!.windows[0]!.layout).toEqual({ type: "pane", pane: 2, cols: 80, rows: 24 });

    const listed = tmux.commands.length;
    tmux.view.notification({ type: "windowAdd", window: 2 });
    expect(tmux.commands.slice(listed)).toEqual([LIST_WINDOWS]);
    tmux.view.notification({ type: "sessionWindowChanged", session: 0, window: 1 });
    expect(tmux.last()!.current).toBe(1);
    tmux.view.notification({ type: "windowClose", window: 1 });
    expect(tmux.last()!.windows).toEqual([]);
  });

  it("closes a window killed from the app, which tmux reports as leaving the session", async () => {
    const tmux = fakeTmux(["@1 1 %1 b25d,80x24,0,0,1 b25d,80x24,0,0,1 bash", "@2 0 %2 b25d,80x24,0,0,2 b25d,80x24,0,0,2 logs"]);
    tmux.view.start();
    await settle();

    tmux.view.notification({ type: "unlinkedWindowClose", window: 2 });
    expect(tmux.last()!.windows.map((window) => window.id)).toEqual([1]);
  });

  it("becomes tabs and panes in the workspace", async () => {
    const tmux = fakeTmux(["@1 1 %1 c0de,80x24,0,0{40x24,0,0,1,39x24,41,0,2} c0de,80x24,0,0{40x24,0,0,1,39x24,41,0,2} bash"]);
    let state: TabsState = {
      tabs: [{ id: "a", layout: { type: "pane", pane: { id: "g", kind: "remote-terminal", host: { id: "h", name: "h", address: "h", port: 22, user: "u", auth: { type: "password" }, jumpHost: null, groupId: null, forwards: [] } } }, activePaneId: "g" }],
      activeId: "a",
    };
    state = tabsReducer(state, { type: "tmuxView", paneId: "g", active: true });
    tmux.view.start();
    await settle();
    state = tabsReducer(state, { type: "tmuxWindows", paneId: "g", ...tmux.last()! });

    expect(state.tabs).toHaveLength(2);
    expect(tabPanes(state.tabs[1]!).map((pane) => pane.kind === "tmux-pane" && pane.tmuxPane)).toEqual([1, 2]);
  });

  it("draws each pane's output on its screen, kept until the screen attaches, and acknowledges it once written", () => {
    const tmux = fakeTmux([]);
    const drawn: number[] = [];
    let finish: (() => void)[] = [];

    tmux.view.output(1, bytes(1000));
    tmux.view.attach(1, { write: (data, done) => { drawn.push(data.byteLength); finish.push(done); }, restore: () => undefined });
    expect(drawn).toEqual([1000]);
    tmux.view.output(1, bytes(OUTPUT_ACK_BATCH));
    expect(drawn).toEqual([1000, OUTPUT_ACK_BATCH]);
    // Not acknowledged until xterm has written it.
    expect(tmux.acknowledged).toEqual([]);
    for (const done of finish) done();
    finish = [];
    expect(tmux.acknowledged).toEqual([1000 + OUTPUT_ACK_BATCH]);
  });

  it("never holds the Host back for a pane nobody shows: its output is acknowledged at once, and only the latest is kept", () => {
    const tmux = fakeTmux([]);
    for (let i = 0; i < 8; i++) tmux.view.output(3, bytes(OUTPUT_ACK_BATCH * 4));

    expect(tmux.acknowledged.reduce((sum, n) => sum + n, 0)).toBe(OUTPUT_ACK_BATCH * 32);
    const drawn: number[] = [];
    tmux.view.attach(3, { write: (data) => drawn.push(data.byteLength), restore: () => undefined });
    expect(drawn.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(PENDING_PANE_OUTPUT);
  });

  it("fetches each pane's history once, one pane at a time, as tmux lists or adds panes", async () => {
    const tmux = fakeTmux(["@1 0 %1 b25d,80x24,0,0,1  bash", "@4 1 %6 c0de,80x24,0,0{40x24,0,0,5,39x24,41,0,6}  vim"]);
    tmux.view.start();
    await settle();

    expect(tmux.fetched).toEqual([1]);
    await tmux.fetchDone();
    expect(tmux.fetched).toEqual([1, 5]);
    await tmux.fetchDone();
    await tmux.fetchDone();
    expect(tmux.fetched).toEqual([1, 5, 6]);

    tmux.view.notification({ type: "layoutChange", window: 1, layout: "c0de,80x24,0,0[80x12,0,0,1,80x11,0,13,2]", visibleLayout: null, flags: "*" });
    tmux.view.notification({ type: "sessionChanged", session: 0, name: "main" });
    await settle();
    expect(tmux.fetched).toEqual([1, 5, 6, 2]);
    // Nothing more is fetched once tmux view ended.
    tmux.view.notification({ type: "layoutChange", window: 1, layout: "c0de,80x24,0,0[80x12,0,0,1,80x11,0,13,3]", visibleLayout: null, flags: "*" });
    tmux.view.close();
    await tmux.fetchDone();
    expect(tmux.fetched).toEqual([1, 5, 6, 2]);
  });

  it("draws a pane's history in place of what it showed, then the output after it", () => {
    const tmux = fakeTmux([]);
    const text = (data: string) => new TextEncoder().encode(data);
    const drawn: string[] = [];
    const finish: (() => void)[] = [];
    const screen = {
      write: (data: Uint8Array, done: () => void) => { drawn.push(`write ${new TextDecoder().decode(data)}`); finish.push(done); },
      restore: (data: Uint8Array, done: () => void) => { drawn.push(`restore ${new TextDecoder().decode(data)}`); finish.push(done); },
    };

    // Before its screen is drawn: only the history and what came after it are kept.
    tmux.view.output(1, text("old"));
    tmux.view.history(1, text("history"));
    tmux.view.output(1, text("new"));
    expect(tmux.acknowledged.reduce((sum, n) => sum + n, 0)).toBe(0);
    tmux.view.attach(1, screen);
    expect(drawn).toEqual(["restore history", "write new"]);

    // On a drawn screen: acknowledged once written, like output.
    tmux.view.history(1, text("again"));
    expect(drawn.at(-1)).toBe("restore again");
    for (const done of finish) done();
    tmux.view.close();
    expect(tmux.acknowledged.reduce((sum, n) => sum + n, 0)).toBe("oldhistorynewagain".length);
  });

  it("types into a pane byte for byte, and nothing once tmux view ended", () => {
    const tmux = fakeTmux([]);
    tmux.view.type(2, "é\r");
    expect(tmux.commands).toEqual(["send-keys -t %2 -H c3 a9 0d"]);

    tmux.view.close();
    tmux.view.type(2, "x");
    tmux.view.notification({ type: "windowAdd", window: 3 });
    expect(tmux.commands).toHaveLength(1);
  });
});

describe("tmux view: the app's actions and its size", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const metrics: TmuxPaneMetrics = { cellWidth: 10, cellHeight: 20, chromeWidth: 30, chromeHeight: 16 };
  const screen = { write: () => undefined, restore: () => undefined, metrics: () => metrics };

  it("does what the app asks in order and resolves with tmux's refusal, if any", async () => {
    const tmux = fakeTmux([], (action) => action.type === "splitPane" ? "no space for new pane" : undefined);

    await expect(tmux.view.run([{ type: "selectPane", pane: 2 }])).resolves.toBeUndefined();
    await expect(tmux.view.run([{ type: "splitPane", pane: 2, orientation: "vertical" }, { type: "killPane", pane: 3 }]))
      .resolves.toBe("no space for new pane");
    expect(tmux.actions.map((action) => action.type)).toEqual(["selectPane", "splitPane", "killPane"]);
  });

  it("sizes tmux's client to the tab, for the shown window's panes and what each pane needs besides its cells", () => {
    // Two panes side by side: each loses 30px; tmux's border between them is a cell the app does not draw.
    const layout = parseTmuxLayoutOrThrow("c0de,80x24,0,0{40x24,0,0,1,39x24,41,0,2}");
    expect(tmuxClientSize({ width: 1000, height: 500 }, metrics, layout)).toEqual({ cols: 95, rows: 24 });
    // Stacked: each loses 16px, and the border between is a row.
    const stacked = parseTmuxLayoutOrThrow("c0de,80x24,0,0[80x12,0,0,1,80x11,0,13,2]");
    expect(tmuxClientSize({ width: 1000, height: 500 }, metrics, stacked)).toEqual({ cols: 97, rows: 24 });
  });

  it("tells tmux the tab's size once a pane can be measured, coalesced while the Window is dragged", async () => {
    const tmux = fakeTmux(["@1 1 %1 b25d,80x24,0,0,1 b25d,80x24,0,0,1 bash"]);
    tmux.view.start();
    await settle();
    tmux.view.area(1, { width: 830, height: 500 });
    expect(tmux.actions).toEqual([]);

    vi.useFakeTimers();
    tmux.view.attach(1, screen);
    expect(tmux.actions).toEqual([{ type: "refreshClient", cols: 80, rows: 24 }]);
    // What each pane needs besides its cells, in cells, for the tab's proportions.
    expect(tmux.last()!.chrome).toEqual({ cols: 3, rows: 0.8 });
    for (const width of [900, 950, 1030]) tmux.view.area(1, { width, height: 500 });
    await vi.advanceTimersByTimeAsync(RESIZE_SEND_MS * 2);
    expect(tmux.actions).toEqual([{ type: "refreshClient", cols: 80, rows: 24 }, { type: "refreshClient", cols: 100, rows: 24 }]);

    tmux.view.close();
    tmux.view.area(1, { width: 500, height: 500 });
    await vi.advanceTimersByTimeAsync(RESIZE_SEND_MS * 2);
    expect(tmux.actions).toHaveLength(2);
  });
});

function parseTmuxLayoutOrThrow(description: string) {
  const layout = parseTmuxLayout(description);
  if (!layout) throw new Error(description);
  return layout;
}
