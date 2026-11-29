import { Terminal } from "@xterm/xterm";
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { startI18n } from "@/i18n";
import type { Host } from "@/lib/ipc/hosts";
import type { ScreenSnapshot } from "@/lib/ipc/screens";
import type { DurableTerminalRef, TerminalMessage } from "@/lib/ipc/terminal";
import { appThemes } from "@/theme/themes";
import { RemoteTerminalView } from "./RemoteTerminalView";
import { savedScreens } from "./screen-history";
import { XtermView } from "./XtermView";
import { attachOutputTimes } from "./output-times";

const notBrowsing = { active: false, onChange: () => ({ dispose() {} }) };

vi.mock("./XtermView", () => ({ XtermView: vi.fn(() => null) }));
vi.mock("@/theme/theme-context", async (original) => ({
  ...await original<typeof import("@/theme/theme-context")>(),
  useTheme: () => ({ theme: appThemes.light }),
}));
vi.mock("@tauri-apps/api/core", () => ({
  Channel: class<T> {
    constructor(public onmessage: (message: T) => void) {}
  },
  invoke: vi.fn(),
  isTauri: () => true,
}));

const host: Host = {
  id: "prod",
  name: "Production",
  address: "prod.local",
  port: 22,
  user: "deploy",
  auth: { type: "password" },
  jumpHost: null,
  groupId: null,
  forwards: [],
};

const durableId = "0123456789abcdef";
const cleanups: (() => void)[] = [];

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
});

beforeEach(() => vi.clearAllMocks());
afterEach(() => act(() => cleanups.splice(0).forEach((cleanup) => cleanup())));

function snapshot(durable?: ScreenSnapshot["durable"]): ScreenSnapshot {
  return { size: { cols: 60, rows: 5 }, offset: 900, screen: "before restart\r\n$ ", durable, view: { scrollOffset: 0 } };
}

/** Mounts a pane restored after a restart whose saved screen is `saved`; resolves once its Terminal opened. */
async function restoredPane(paneId: string, saved: ScreenSnapshot, durable?: DurableTerminalRef, timed = false) {
  const ipc = vi.mocked(invoke);
  ipc.mockImplementation(async (command) => {
    if (command === "screen_snapshot_load") return saved;
    if (command === "remote_terminal_open") return { id: 7, savedHost: true };
  });
  savedScreens.expect([paneId]);
  const root = createRoot(document.createElement("div"));
  const terminal = new Terminal({ cols: 60, rows: 5, allowProposedApi: true });
  const times = timed ? attachOutputTimes(terminal) : undefined;
  act(() => root.render(
    <RemoteTerminalView paneId={paneId} host={{ ...host, durableTerminal: true }} durable={durable} onEditHost={() => {}} onClose={() => {}} />,
  ));
  let detach: (() => void) | undefined;
  await act(async () => { detach = vi.mocked(XtermView).mock.lastCall![0].attach(terminal, { hover() {} }, notBrowsing, () => {}, times); });
  await vi.waitFor(() => expect(ipc.mock.calls.some(([command]) => command === "remote_terminal_open")).toBe(true));
  cleanups.push(() => {
    detach?.();
    times?.dispose();
    terminal.dispose();
    root.unmount();
  });
  const [, args] = ipc.mock.calls.find(([command]) => command === "remote_terminal_open")!;
  const { onEvent, durable: attach } = args as { onEvent: { onmessage: (message: TerminalMessage) => void }; durable?: unknown };
  const text = () => {
    const buffer = terminal.buffer.active;
    return Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)!.translateToString(true).trimEnd()).join("\n").trimEnd();
  };
  return { terminal, onEvent, attach, text, times };
}

it("shows a restored pane's last screen, then a line, then its new shell", async () => {
  const pane = await restoredPane("restored-new-shell", snapshot());
  expect(pane.attach).toBeUndefined();
  expect(pane.text()).toBe("before restart\n$\nRestored from the previous session");

  await act(async () => {
    pane.onEvent.onmessage(Array.from(new TextEncoder().encode("fresh$ ")));
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  await vi.waitFor(() => expect(pane.text()).toBe("before restart\n$\nRestored from the previous session\nfresh$"));
});

it("attaches a restored Durable Terminal right where its saved screen ends, with no line in between", async () => {
  const pane = await restoredPane(
    "restored-durable",
    snapshot({ id: durableId, from: 4096, integrated: true }),
    { id: durableId, from: 12 },
  );
  expect(pane.attach).toEqual({ id: durableId, from: 4096, integrated: true });
  expect(pane.text()).toBe("before restart\n$");
});

it("hands the pane's Shell integration check value on with either way of attaching, never from the saved screen", async () => {
  const check = "0123456789abcdef0123456789abcdef";
  const saved = await restoredPane(
    "restored-checked",
    snapshot({ id: durableId, from: 4096, integrated: true }),
    { id: durableId, from: 12, check },
  );
  expect(saved.attach).toEqual({ id: durableId, from: 4096, integrated: true, check });
  vi.mocked(invoke).mockClear();
  const replayed = await restoredPane("replayed-checked", snapshot(), { id: durableId, from: 12, check });
  expect(replayed.attach).toEqual({ id: durableId, from: 12, check });
});

it("replays a Durable Terminal from its start when the saved screen does not end in its output", async () => {
  const pane = await restoredPane("restored-other-durable", snapshot(), { id: durableId, from: 12 });
  expect(pane.attach).toEqual({ id: durableId, from: 12 });
  expect(pane.text()).toBe("");
});

it("gives a restored screen's rows no time, and a new shell's rows the time its output arrived", async () => {
  const pane = await restoredPane("restored-times", snapshot(), undefined, true);
  await act(async () => {
    pane.onEvent.onmessage({ outputTime: 1_700_000_000_000 });
    pane.onEvent.onmessage(Array.from(new TextEncoder().encode("fresh$ ")));
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  await vi.waitFor(() => expect(pane.text()).toContain("fresh$"));
  const buffer = pane.terminal.buffer.normal;
  const fresh = Array.from({ length: buffer.length }, (_, line) => line).find((line) => buffer.getLine(line)!.translateToString(true).startsWith("fresh"))!;
  expect([0, 1, 2].map((line) => pane.times!.timeAt(line))).toEqual([undefined, undefined, undefined]);
  expect(pane.times!.timeAt(fresh)).toBe(1_700_000_000_000);
});

it("gives a Durable Terminal's replayed output no time, and its live output after the replay its own", async () => {
  const pane = await restoredPane("replayed-times", snapshot(), { id: durableId, from: 12 }, true);
  await act(async () => {
    pane.onEvent.onmessage({ replaying: true });
    pane.onEvent.onmessage({ outputTime: 1_000 });
    pane.onEvent.onmessage(Array.from(new TextEncoder().encode("old output\r\n")));
    pane.onEvent.onmessage({ replaying: false });
    pane.onEvent.onmessage({ outputTime: 9_000 });
    pane.onEvent.onmessage(Array.from(new TextEncoder().encode("live")));
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  await vi.waitFor(() => expect(pane.text()).toBe("old output\nlive"));
  expect([pane.times!.timeAt(0), pane.times!.timeAt(1)]).toEqual([undefined, 9_000]);
});
