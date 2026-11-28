import { Terminal } from "@xterm/xterm";
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { startI18n } from "@/i18n";
import type { Host } from "@/lib/ipc/hosts";
import type { TerminalMessage } from "@/lib/ipc/terminal";
import { appThemes } from "@/theme/themes";
import { paneTypings } from "./pane-typing";
import { RemoteTerminalView } from "./RemoteTerminalView";
import { XtermView } from "./XtermView";

vi.mock("./XtermView", () => ({ XtermView: vi.fn(() => null) }));
vi.mock("@/theme/theme-context", async (original) => ({
  ...await original<typeof import("@/theme/theme-context")>(),
  useTheme: () => ({ theme: appThemes.light }),
}));
vi.mock("@tauri-apps/api/core", () => ({
  Channel: class<T> {
    constructor(public onmessage: (message: T) => void) {}
  },
  invoke: vi.fn(async (command: string) => {
    if (command === "remote_terminal_open") return { id: 7, savedHost: true };
    if (command === "terminal_tmux_command") return { ok: true, lines: [] };
  }),
  isTauri: () => true,
}));

const host: Host = {
  id: "prod", name: "Production", address: "prod.local", port: 22, user: "deploy",
  auth: { type: "password" }, jumpHost: null, groupId: null, forwards: [],
};
const paneId = "typing-pane";
const notBrowsing = { active: false, onChange: () => ({ dispose() {} }) };

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
});

beforeEach(() => vi.clearAllMocks());

async function view(browse = notBrowsing) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const terminal = new Terminal({ allowProposedApi: true });
  const paste = vi.fn();
  act(() => root.render(<RemoteTerminalView paneId={paneId} host={host} onEditHost={() => {}} onClose={() => {}} />));
  let detach: (() => void) | undefined;
  await act(async () => { detach = vi.mocked(XtermView).mock.calls.at(-1)![0].attach(terminal, { hover() {} }, browse, paste); });
  const calls = (name: string) => vi.mocked(invoke).mock.calls.filter(([command]) => command === name).map(([, args]) => args);
  const send = async (message: TerminalMessage) => {
    const { onEvent } = calls("remote_terminal_open").at(-1) as { onEvent: { onmessage(message: TerminalMessage): void } };
    await act(async () => { onEvent.onmessage(message); });
  };
  return {
    paste,
    writes: () => calls("terminal_write").map((args) => (args as { data: string }).data),
    prompt: async () => {
      await send({ shellIntegration: { type: "availability", status: "available" } });
      await send({ shellIntegration: { type: "promptStart", promptId: 1 } });
    },
    enterTmux: () => send({ tmux: { type: "entered" } }),
    cleanUp: () => act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
      container.remove();
    }),
  };
}

it("runs a command typed from the File panel at an empty prompt, in this Terminal alone", async () => {
  const screen = await view();
  try {
    await screen.prompt();
    expect(paneTypings.get(paneId)!.command("cd /srv/app")).toBe("ran");
    expect(screen.writes()).toEqual(["cd /srv/app\r"]);
    expect(screen.paste).not.toHaveBeenCalled();
  } finally {
    screen.cleanUp();
  }
  expect(paneTypings.get(paneId)).toBeUndefined();
});

it("only pastes the command, without Enter, while the shell is not at an empty prompt", async () => {
  const screen = await view();
  try {
    expect(paneTypings.get(paneId)!.command("cd /srv/app")).toBe("typed");
    expect(screen.paste).toHaveBeenCalledWith("cd /srv/app");
    expect(screen.writes()).toEqual([]);
  } finally {
    screen.cleanUp();
  }
});

it("inserts paths as a paste, never with Enter, even at an empty prompt", async () => {
  const screen = await view();
  try {
    await screen.prompt();
    expect(paneTypings.get(paneId)!.insert("'/srv/my file' ")).toBe("typed");
    expect(screen.paste).toHaveBeenCalledWith("'/srv/my file' ");
    expect(screen.writes()).toEqual([]);
  } finally {
    screen.cleanUp();
  }
});

it("types nothing in browse mode or in tmux view", async () => {
  const browsing = await view({ active: true, onChange: () => ({ dispose() {} }) });
  try {
    await browsing.prompt();
    expect(paneTypings.get(paneId)!.command("cd /srv")).toBe("browse");
    expect(paneTypings.get(paneId)!.insert("/srv")).toBe("browse");
    expect(browsing.paste).not.toHaveBeenCalled();
    expect(browsing.writes()).toEqual([]);
  } finally {
    browsing.cleanUp();
  }
  const tmux = await view();
  try {
    await tmux.enterTmux();
    expect(paneTypings.get(paneId)!.insert("/srv")).toBe("refused");
    expect(paneTypings.get(paneId)!.command("cd /srv")).toBe("refused");
    expect(tmux.paste).not.toHaveBeenCalled();
  } finally {
    tmux.cleanUp();
  }
});
