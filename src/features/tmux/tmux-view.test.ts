import { describe, expect, it } from "vitest";
import { OUTPUT_ACK_BATCH } from "@/features/terminal/output-acks";
import { tabPanes, tabsReducer, type TabsState } from "@/features/workspace/tabs";
import type { TmuxReply } from "@/lib/ipc/terminal";
import { createTmuxView, LIST_WINDOWS, PENDING_PANE_OUTPUT, type TmuxWindowsChange } from "./tmux-view";

/** A fake tmux: replies to `list-windows` with `listing`, records every command. */
function fakeTmux(listing: string[]) {
  const commands: string[] = [];
  const acknowledged: number[] = [];
  const changes: TmuxWindowsChange[] = [];
  const view = createTmuxView({
    command(command) {
      commands.push(command);
      return Promise.resolve<TmuxReply>(command === LIST_WINDOWS ? { ok: true, lines: listing } : { ok: true, lines: [] });
    },
    acknowledge: (bytes) => acknowledged.push(bytes),
  }, (change) => changes.push(change));
  return { view, commands, acknowledged, changes, last: () => changes.at(-1) };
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
    tmux.view.attach(1, { write: (data, done) => { drawn.push(data.byteLength); finish.push(done); } });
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
    tmux.view.attach(3, { write: (data) => drawn.push(data.byteLength) });
    expect(drawn.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(PENDING_PANE_OUTPUT);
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
