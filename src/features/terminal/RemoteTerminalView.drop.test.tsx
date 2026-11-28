import { Terminal } from "@xterm/xterm";
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { terminalCwds } from "@/features/files/terminalCwds";
import { useOsFileDrop } from "@/features/transfers/use-os-file-drop";
import { toastStore } from "@/features/toasts/toastStore";
import i18n, { startI18n } from "@/i18n";
import type { Host } from "@/lib/ipc/hosts";
import { getSetting, setSetting } from "@/lib/storage";
import { appThemes } from "@/theme/themes";
import { RemoteTerminalView } from "./RemoteTerminalView";
import { XtermView } from "./XtermView";
import { defaultTerminalPrefs, terminalSetting, type TerminalRemoteFileDrop } from "./terminal-prefs";

/** Browse mode as a backend sees it, never on. */
const notBrowsing = { active: false, onChange: () => ({ dispose() {} }) };

vi.mock("./XtermView", () => ({ XtermView: vi.fn(() => null) }));
vi.mock("@/theme/theme-context", async (original) => ({
  ...await original<typeof import("@/theme/theme-context")>(),
  useTheme: () => ({ theme: appThemes.light }),
}));
// Native file drops come from Tauri; the test drops through the hook's callback.
vi.mock("@/features/transfers/use-os-file-drop", () => ({ useOsFileDrop: vi.fn(() => ({ over: false })) }));
vi.mock("@tauri-apps/api/core", () => ({
  Channel: class<T> {
    constructor(public onmessage: (message: T) => void) {}
  },
  invoke: vi.fn(async (command: string) => {
    if (command === "remote_terminal_open") return { id: 7, savedHost: true };
    if (command === "transfers_upload") return [];
  }),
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

const paneId = "drop-pane";
const paths = ["/Users/me/my file.txt", "/tmp/it's $HOME"];
const quoted = "'/Users/me/my file.txt' '/tmp/it'\\''s $HOME'";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
});

beforeEach(() => {
  vi.clearAllMocks();
  terminalCwds.report(paneId, "/srv/app");
});

afterEach(() => {
  setSetting(terminalSetting, defaultTerminalPrefs);
  terminalCwds.resetReport(paneId);
});

async function view(remoteFileDrop: TerminalRemoteFileDrop, browse = notBrowsing) {
  setSetting(terminalSetting, { ...defaultTerminalPrefs, remoteFileDrop });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const terminal = new Terminal({ allowProposedApi: true });
  act(() => root.render(<RemoteTerminalView paneId={paneId} host={host} onEditHost={() => {}} onClose={() => {}} />));
  let detach: (() => void) | undefined;
  await act(async () => { detach = vi.mocked(XtermView).mock.calls.at(-1)![0].attach(terminal, { hover() {} }, browse); });
  const calls = (name: string) => vi.mocked(invoke).mock.calls.filter(([command]) => command === name).map(([, args]) => args);
  return {
    drop: async (dropped: string[]) => {
      await act(async () => { vi.mocked(useOsFileDrop).mock.calls.at(-1)![2](dropped); });
    },
    writes: () => calls("terminal_write").map((args) => (args as { data: string }).data),
    uploads: () => calls("transfers_upload"),
    dialog: () => document.body.querySelector('[role="dialog"]'),
    click: async (text: string) => {
      const button = [...document.body.querySelectorAll("button")].find((item) => item.textContent === text);
      if (!button) throw new Error(`No button ${text}`);
      await act(async () => button.click());
    },
    remember: () => act(() => document.body.querySelector<HTMLButtonElement>('[role="dialog"] [role="checkbox"]')!.click()),
    cleanUp: () => act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
      container.remove();
    }),
  };
}

it("asks, then types the dropped paths quoted for the shell without remembering", async () => {
  const screen = await view("ask");
  try {
    await screen.drop(paths);
    expect(screen.dialog()?.textContent).toContain("Production");
    expect(screen.writes()).toEqual([]);
    await screen.click("Type paths");
    expect(screen.dialog()).toBeNull();
    expect(screen.writes()).toEqual([quoted]);
    expect(screen.uploads()).toEqual([]);
    expect(getSetting(terminalSetting).remoteFileDrop).toBe("ask");
  } finally {
    screen.cleanUp();
  }
});

it("asks, then uploads into the Terminal's folder and remembers the choice", async () => {
  const screen = await view("ask");
  try {
    await screen.drop(paths);
    screen.remember();
    await screen.click("Upload");
    expect(screen.dialog()).toBeNull();
    expect(screen.uploads()).toEqual([{ host: { id: "prod", name: "Production" }, paths, remoteDir: "/srv/app" }]);
    expect(screen.writes()).toEqual([]);
    expect(getSetting(terminalSetting).remoteFileDrop).toBe("upload");

    await screen.drop(["/tmp/next.log"]);
    expect(screen.dialog()).toBeNull();
    expect(screen.uploads()).toHaveLength(2);
  } finally {
    screen.cleanUp();
  }
});

it("types the paths at once when that choice was remembered", async () => {
  const screen = await view("path");
  try {
    await screen.drop(paths);
    expect(screen.dialog()).toBeNull();
    expect(screen.writes()).toEqual([quoted]);
    expect(screen.uploads()).toEqual([]);
  } finally {
    screen.cleanUp();
  }
});

it("still asks for a folder when uploading before the shell has reported one", async () => {
  terminalCwds.resetReport(paneId);
  const screen = await view("ask");
  try {
    await screen.drop(paths);
    await screen.click("Upload");
    expect(screen.dialog()?.textContent).toContain("Choose an upload folder");
    expect(screen.uploads()).toEqual([]);
  } finally {
    screen.cleanUp();
  }
});

it("types no paths into a Terminal in browse mode, and still uploads", async () => {
  const screen = await view("path", { active: true, onChange: () => ({ dispose() {} }) });
  try {
    await screen.drop(paths);
    expect(screen.writes()).toEqual([]);
    expect(toastStore.getState().visible.map(({ message }) => message(i18n.t))).toContain(
      "Browse mode is on, so nothing is typed into this Terminal. Press Esc to leave it.",
    );
    setSetting(terminalSetting, { ...defaultTerminalPrefs, remoteFileDrop: "upload" });
    await screen.drop(paths);
    expect(screen.uploads()).toHaveLength(1);
  } finally {
    screen.cleanUp();
  }
});
