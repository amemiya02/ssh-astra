import { Terminal } from "@xterm/xterm";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentReviewDialog } from "@/features/agent/AgentReviewDialog";
import { agentAccessSetting } from "@/features/agent/agent-access";
import { filesSetting } from "@/features/files/file-prefs";
import { fileBrowsers } from "@/features/files/fileBrowsers";
import { directoryVisits } from "@/features/files/recent-directories";
import { terminalCwds } from "@/features/files/terminalCwds";
import { BroadcastPaneContext, createBroadcast, isBroadcastRecipient, leftBroadcast } from "@/features/workspace/broadcast";
import { paneSignals } from "@/features/workspace/pane-signals";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import { createTabActivity, TabActivityContext } from "@/features/workspace/tab-activity";
import { startI18n } from "@/i18n";
import type { ConnectProgress } from "@/lib/ipc/connect";
import type { Host } from "@/lib/ipc/hosts";
import type { ConnectionState, ShellIntegrationEvent, TerminalMessage } from "@/lib/ipc/terminal";
import { getSetting, setSetting, startSettings } from "@/lib/storage";
import { appThemes } from "@/theme/themes";
import { RemoteTerminalView } from "./RemoteTerminalView";
import { XtermView } from "./XtermView";
import { browseModes } from "./browse-mode";
import { terminalSetting } from "./terminal-prefs";
import { OUTPUT_MERGE_MS } from "./output-merge";
import { LIST_WINDOWS, tmuxViews, type TmuxWorkspaceChange } from "@/features/tmux/tmux-view";
import { screenText } from "./screen-text";
import { TriggerSendDialog } from "./TriggerSendDialog";
import { triggerApprovalSetting } from "./trigger-send";
import { triggerSetting } from "./triggers";
import { timedSends } from "./timed-send-runs";

/** Browse mode as a backend sees it, never on. */
const notBrowsing = { active: false, onChange: () => ({ dispose() {} }) };

vi.mock("./XtermView", () => ({ XtermView: vi.fn(() => null) }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ readText: vi.fn(), writeText: vi.fn(async () => undefined) }));
// The mocked XtermView leaves no ThemeProvider to need; the Command marks still read the painted theme.
vi.mock("@/theme/theme-context", async (original) => ({
  ...await original<typeof import("@/theme/theme-context")>(),
  useTheme: () => ({ theme: appThemes.light }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => "/Users/me/Downloads") }));
vi.mock("@tauri-apps/api/core", () => ({
  Channel: class<T> {
    constructor(public onmessage: (message: T) => void) {}
  },
  invoke: vi.fn(async (command: string) => command === "remote_terminal_open" ? { id: 7, savedHost: true } : undefined),
  isTauri: () => true,
}));

const host: Host = {
  id: "prod",
  name: "Production",
  address: "prod.local",
  port: 22,
  user: "deploy",
  auth: { type: "password" },
  jumpHost: "jump",
  groupId: null,
  forwards: [],
};

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
});

beforeEach(() => vi.clearAllMocks());

it("returns the rendered viewport and recent scrollback through its own Terminal channel", async () => {
  const root = createRoot(document.createElement("div"));
  const terminal = new Terminal({ cols: 28, rows: 2, allowProposedApi: true });
  const ipc = vi.mocked(invoke);
  ipc.mockImplementation(async (command) => command === "remote_terminal_open" ? { id: 7, savedHost: true } : undefined);
  act(() => root.render(
    <RemoteTerminalView paneId="agent-pane" host={host} onEditHost={() => {}} onClose={() => {}} />,
  ));
  let detach: (() => void) | undefined;
  try {
    await act(async () => { detach = vi.mocked(XtermView).mock.lastCall![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    const { onEvent } = ipc.mock.calls.find(([command]) => command === "remote_terminal_open")![1] as {
      onEvent: { onmessage: (message: TerminalMessage) => void };
    };
    await new Promise<void>((resolve) => terminal.write(
      "older\r\nrecent\r\nold\x1b[2K\r\x1b[31mvisible\x1b[0m\r\nlast", resolve,
    ));
    act(() => onEvent.onmessage({ agentScreen: { requestId: 31, scrollbackLines: 1 } }));
    expect(ipc).toHaveBeenCalledWith("terminal_agent_screen", {
      requestId: 31, snapshot: { screen: "visible\nlast", scrollback: "recent", truncated: false },
    });
    terminal.scrollLines(-1);
    act(() => onEvent.onmessage({ agentScreen: { requestId: 32, scrollbackLines: 1 } }));
    expect(ipc).toHaveBeenCalledWith("terminal_agent_screen", {
      requestId: 32, snapshot: { screen: "recent\nvisible", scrollback: "older", truncated: false },
    });
    expect(ipc.mock.calls.filter(([command]) => command === "terminal_write")).toEqual([]);
  } finally {
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
  }
});

it("hands its shell's directory reports to the recent directories until the Connection drops", async () => {
  const report = vi.spyOn(directoryVisits, "report");
  const leave = vi.spyOn(directoryVisits, "leave");
  const root = createRoot(document.createElement("div"));
  const terminal = new Terminal({ allowProposedApi: true });
  const ipc = vi.mocked(invoke);
  ipc.mockImplementation(async (command) => command === "remote_terminal_open" ? { id: 7, savedHost: true } : undefined);
  act(() => root.render(<RemoteTerminalView paneId="cwd-pane" host={host} onEditHost={() => {}} onClose={() => {}} />));
  let detach: (() => void) | undefined;
  try {
    await act(async () => { detach = vi.mocked(XtermView).mock.lastCall![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    const { onEvent } = ipc.mock.calls.find(([command]) => command === "remote_terminal_open")![1] as {
      onEvent: { onmessage: (message: TerminalMessage) => void };
    };
    act(() => onEvent.onmessage({ cwd: "/srv/app" }));
    expect(report).toHaveBeenCalledWith("cwd-pane", expect.objectContaining({ id: "prod" }), "/srv/app");
    leave.mockClear();
    act(() => onEvent.onmessage({ connection: { state: "reconnecting", attempt: 1, attempts: 3 } }));
    expect(leave).toHaveBeenCalledWith("cwd-pane");
  } finally {
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
    report.mockRestore();
    leave.mockRestore();
  }
});

it("asks for a download folder with the system picker and answers through its own Terminal", async () => {
  const root = createRoot(document.createElement("div"));
  const terminal = new Terminal({ allowProposedApi: true });
  const ipc = vi.mocked(invoke);
  act(() => root.render(
    <RemoteTerminalView paneId="transfer-pane" host={host} onEditHost={() => {}} onClose={() => {}} />,
  ));
  let detach: (() => void) | undefined;
  try {
    await act(async () => { detach = vi.mocked(XtermView).mock.lastCall![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    const { onEvent } = ipc.mock.calls.find(([command]) => command === "remote_terminal_open")![1] as {
      onEvent: { onmessage: (message: TerminalMessage) => void };
    };
    await act(async () => onEvent.onmessage({ inTerminalTransfer: { requestId: 4, question: "downloadDirectory" } }));
    expect(open).toHaveBeenCalledWith({ directory: true, multiple: false, title: "Save downloaded files in" });
    expect(ipc).toHaveBeenCalledWith("terminal_transfer_answer", { requestId: 4, paths: ["/Users/me/Downloads"] });

    vi.mocked(open).mockResolvedValueOnce(null);
    await act(async () => onEvent.onmessage({ inTerminalTransfer: { requestId: 5, question: "downloadDirectory" } }));
    expect(ipc).toHaveBeenCalledWith("terminal_transfer_answer", { requestId: 5, paths: null });
  } finally {
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
  }
});

it("asks before a download, keeps the answer only when told to, and closes a withdrawn question", async () => {
  const root = createRoot(document.createElement("div"));
  const terminal = new Terminal({ allowProposedApi: true });
  const ipc = vi.mocked(invoke);
  act(() => root.render(
    <RemoteTerminalView paneId="accept-pane" host={host} onEditHost={() => {}} onClose={() => {}} />,
  ));
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
  const button = (name: string) => [...dialog()!.querySelectorAll("button")].find((item) => item.textContent === name)!;
  let detach: (() => void) | undefined;
  try {
    await act(async () => { detach = vi.mocked(XtermView).mock.lastCall![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    const { onEvent } = ipc.mock.calls.filter(([command]) => command === "remote_terminal_open").at(-1)![1] as {
      onEvent: { onmessage: (message: TerminalMessage) => void };
    };
    const accepted = () => ipc.mock.calls.filter(([command]) => command === "terminal_transfer_accept").map(([, args]) => args);

    await act(async () => onEvent.onmessage({ inTerminalTransfer: { requestId: 8, question: "acceptDownload" } }));
    expect(dialog()?.textContent).toContain("Save files from Production?");
    expect(open).not.toHaveBeenCalled();
    const remember = [...dialog()!.querySelectorAll("label")].find((label) => label.textContent === "Remember for this Host")!.control!;
    act(() => (remember as HTMLElement).click());
    await act(async () => button("Accept").click());
    expect(accepted()).toEqual([{ requestId: 8, accept: true, remember: true }]);
    expect(dialog()).toBeNull();

    await act(async () => onEvent.onmessage({ inTerminalTransfer: { requestId: 9, question: "acceptDownload" } }));
    await act(async () => button("Decline").click());
    expect(accepted().at(-1)).toEqual({ requestId: 9, accept: false, remember: false });

    await act(async () => onEvent.onmessage({ inTerminalTransfer: { requestId: 10, question: "acceptDownload" } }));
    expect(dialog()).not.toBeNull();
    await act(async () => onEvent.onmessage({ inTerminalTransferWithdrawn: 10 }));
    expect(dialog()).toBeNull();
    expect(accepted()).toHaveLength(2);
  } finally {
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
  }
});

it("asks for files or folders to upload with the system picker", async () => {
  const root = createRoot(document.createElement("div"));
  const terminal = new Terminal({ allowProposedApi: true });
  const ipc = vi.mocked(invoke);
  act(() => root.render(
    <RemoteTerminalView paneId="upload-pane" host={host} onEditHost={() => {}} onClose={() => {}} />,
  ));
  let detach: (() => void) | undefined;
  try {
    await act(async () => { detach = vi.mocked(XtermView).mock.lastCall![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    const { onEvent } = ipc.mock.calls.filter(([command]) => command === "remote_terminal_open").at(-1)![1] as {
      onEvent: { onmessage: (message: TerminalMessage) => void };
    };
    vi.mocked(open).mockResolvedValueOnce(["/Users/me/a.txt", "/Users/me/b.txt"] as never);
    await act(async () => onEvent.onmessage({ inTerminalTransfer: { requestId: 6, question: "uploadFiles" } }));
    expect(open).toHaveBeenCalledWith({ directory: false, multiple: true, title: "Choose files to upload" });
    expect(ipc).toHaveBeenCalledWith("terminal_transfer_answer", {
      requestId: 6, paths: ["/Users/me/a.txt", "/Users/me/b.txt"],
    });

    vi.mocked(open).mockResolvedValueOnce(null);
    await act(async () => onEvent.onmessage({ inTerminalTransfer: { requestId: 7, question: "uploadFolders" } }));
    expect(open).toHaveBeenCalledWith({ directory: true, multiple: true, title: "Choose folders to upload" });
    expect(ipc).toHaveBeenCalledWith("terminal_transfer_answer", { requestId: 7, paths: null });
  } finally {
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
  }
});

it("tells the core while Broadcast types into it, and leaves Broadcast while its transfer runs", async () => {
  const paneId = "broadcast-transfer-pane";
  const root = createRoot(document.createElement("div"));
  const terminal = new Terminal({ allowProposedApi: true });
  const broadcast = createBroadcast();
  broadcast.register("tab", "source-pane", vi.fn());
  broadcast.updateWorkspace("source-pane", ["tab"], ["source-pane", paneId]);
  const ipc = vi.mocked(invoke);
  const told = () => ipc.mock.calls.filter(([command]) => command === "terminal_set_broadcasting").map(([, args]) => args);

  act(() => root.render(
    <BroadcastPaneContext.Provider value={{ broadcast, tabId: "tab", paneId }}>
      <RemoteTerminalView paneId={paneId} host={host} onEditHost={() => {}} onClose={() => {}} />
    </BroadcastPaneContext.Provider>,
  ));
  let detach: (() => void) | undefined;
  try {
    await act(async () => { detach = vi.mocked(XtermView).mock.lastCall![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    expect(told()).toEqual([]);
    act(() => broadcast.toggle("tab", "tab"));
    expect(told()).toEqual([{ id: 7, on: true }]);

    const { onEvent } = ipc.mock.calls.filter(([command]) => command === "remote_terminal_open").at(-1)![1] as {
      onEvent: { onmessage: (message: TerminalMessage) => void };
    };
    act(() => onEvent.onmessage({ inTerminalTransferRunning: true }));
    expect(isBroadcastRecipient(broadcast.store.getState(), paneId)).toBe(false);
    act(() => onEvent.onmessage({ inTerminalTransferRunning: false }));
    expect(isBroadcastRecipient(broadcast.store.getState(), paneId)).toBe(true);

    act(() => broadcast.stop());
    expect(told()).toEqual([{ id: 7, on: true }, { id: 7, on: false }]);
  } finally {
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
  }
});

it("tells the core while Browse mode is on, and says idle keepalive is off where Shell integration is", async () => {
  const paneId = "keepalive-pane";
  const container = document.createElement("div");
  const root = createRoot(container);
  const terminal = new Terminal({ allowProposedApi: true });
  const ipc = vi.mocked(invoke);
  const told = () => ipc.mock.calls.filter(([command]) => command === "terminal_set_browsing").map(([, args]) => args);

  act(() => root.render(<RemoteTerminalView paneId={paneId} host={{ ...host, idleKeepaliveSeconds: 60 }} onEditHost={() => {}} onClose={() => {}} />));
  let detach: (() => void) | undefined;
  try {
    await act(async () => { detach = vi.mocked(XtermView).mock.lastCall![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    expect(told()).toEqual([]);
    act(() => browseModes.set(paneId, () => {}));
    expect(told()).toEqual([{ id: 7, on: true }]);
    act(() => browseModes.set(paneId, null));
    expect(told()).toEqual([{ id: 7, on: true }, { id: 7, on: false }]);

    const { onEvent } = ipc.mock.calls.filter(([command]) => command === "remote_terminal_open").at(-1)![1] as {
      onEvent: { onmessage: (message: TerminalMessage) => void };
    };
    act(() => onEvent.onmessage({ shellIntegration: { type: "availability", status: "multiplexer" } }));
    expect(container.textContent).toContain("Idle keepalive is off in this Terminal.");
    act(() => onEvent.onmessage({ shellIntegration: { type: "availability", status: "available" } }));
    expect(container.textContent).not.toContain("Idle keepalive");
  } finally {
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
  }
});

it("reviews the exact pending command with a separate clipboard choice", async () => {
  const paneId = "review-pane";
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const terminal = new Terminal({ allowProposedApi: true });
  const ipc = vi.mocked(invoke);
  ipc.mockImplementation(async (command, args) => {
    if (command === "remote_terminal_open") return { id: 7, savedHost: true };
    if (command === "terminal_agent_review_answer" && (args as { choice: string }).choice === "copy") return "copied";
  });
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  setSetting(agentAccessSetting, { enabled: true });
  act(() => root.render(<>
    <AgentReviewDialog />
    <RemoteTerminalView paneId={paneId} host={{ ...host, agentAccess: "approval" }} onEditHost={() => {}} onClose={() => {}} />
  </>));
  let detach: (() => void) | undefined;
  try {
    await act(async () => { detach = vi.mocked(XtermView).mock.lastCall![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    const { onEvent } = ipc.mock.calls.find(([command]) => command === "remote_terminal_open")![1] as {
      onEvent: { onmessage: (message: TerminalMessage) => void };
    };
    const request = { kind: "command" as const, id: 31, terminalId: 7, host: "Production", promptId: 2, command: "  printf '%s' 'hello there'  " };
    act(() => onEvent.onmessage({ agentReview: request }));
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(ipc).toHaveBeenCalledWith("terminal_agent_review_answer", { id: 31, choice: "unavailable" });

    act(() => {
      onEvent.onmessage({ shellIntegration: { type: "availability", status: "available" } });
      onEvent.onmessage({ shellIntegration: { type: "promptStart", promptId: 2 } });
      onEvent.onmessage({ agentReview: { ...request, id: 32 } });
    });
    expect(ipc).toHaveBeenCalledWith("notification_request_attention");
    expect(ipc).toHaveBeenCalledWith("notification_show", {
      title: "Review an agent command",
      body: "Open SSH Astra to review a command proposal.",
    });
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("Production");
    expect(dialog?.textContent).toContain("Terminal #7");
    expect(dialog?.querySelector("code")?.textContent).toBe(request.command);
    const copy = Array.from(dialog?.querySelectorAll("button") ?? []).find((button) => button.textContent === "Copy command");
    expect(copy).toBeDefined();
    act(() => copy?.click());
    expect(ipc).toHaveBeenCalledWith("terminal_agent_review_answer", { id: 32, choice: "copy" });
    expect(ipc.mock.calls.filter(([command]) => command === "terminal_write")).toEqual([]);

    act(() => {
      onEvent.onmessage({ agentReview: { ...request, id: 33 } });
      onEvent.onmessage({ shellIntegration: { type: "promptStart", promptId: 3 } });
    });
    expect(ipc).toHaveBeenCalledWith("terminal_agent_review_answer", { id: 33, choice: "unavailable" });

    act(() => onEvent.onmessage({ agentReview: { ...request, id: 34, promptId: 3 } }));
    const reject = Array.from(document.body.querySelectorAll('[role="dialog"] button'))
      .find((button): button is HTMLButtonElement => button instanceof HTMLButtonElement && button.textContent === "Reject");
    expect(reject).toBeDefined();
    act(() => reject?.click());
    expect(ipc).toHaveBeenCalledWith("terminal_agent_review_answer", { id: 34, choice: "reject" });

    act(() => {
      onEvent.onmessage({ agentReview: { ...request, id: 35, promptId: 3 } });
      onEvent.onmessage({ agentReviewClosed: 35 });
    });
    expect(ipc.mock.calls.filter(([command, args]) =>
      command === "terminal_agent_review_answer" && (args as { id: number }).id === 35)).toEqual([]);
  } finally {
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
    focus.mockRestore();
    container.remove();
    setSetting(agentAccessSetting, { enabled: false });
  }
});

it("shows the exact remote path and preview and requires approval for each write", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const terminal = new Terminal({ allowProposedApi: true });
  const ipc = vi.mocked(invoke);
  const terminalPrefs = getSetting(terminalSetting);
  ipc.mockImplementation(async (command, args) => {
    if (command === "remote_terminal_open") return { id: 7, savedHost: true };
    if (command === "terminal_agent_review_answer" && (args as { choice: string }).choice === "approve") return "written";
  });
  setSetting(agentAccessSetting, { enabled: true });
  setSetting(terminalSetting, { ...terminalPrefs, shellIntegration: false });
  const pane = <RemoteTerminalView paneId="file-review-pane" host={{ ...host, agentAccess: "approval" }} onEditHost={() => {}} onClose={() => {}} />;
  act(() => root.render(<><AgentReviewDialog />{pane}</>));
  let detach: (() => void) | undefined;
  try {
    await act(async () => { detach = vi.mocked(XtermView).mock.lastCall![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    const { onEvent } = ipc.mock.calls.find(([command]) => command === "remote_terminal_open")![1] as {
      onEvent: { onmessage: (message: TerminalMessage) => void };
    };
    const request = { kind: "fileWrite" as const, id: 41, terminalId: 7, host: "Production", path: "/الملفات/ 空格 .txt",
      preview: { current: null, proposed: { size: 6, sha256: "0".repeat(64) }, body: { kind: "binary" as const } } };
    act(() => onEvent.onmessage({ agentReview: request }));
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("Production");
    expect(dialog?.textContent).toContain("6 bytes");
    expect(dialog?.querySelector("code")?.textContent).toBe(request.path);
    expect(Array.from(dialog?.querySelectorAll("code bdi") ?? []).map((segment) => segment.textContent))
      .toEqual(["الملفات", " 空格 .txt"]);
    expect(ipc).not.toHaveBeenCalledWith("terminal_agent_review_answer", expect.anything());
    const button = (name: string) => Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
      .find((candidate) => candidate.textContent === name);
    expect(button("Approve once")).toBeDefined();
    await act(async () => button("Approve once")?.click());
    expect(ipc).toHaveBeenCalledWith("terminal_agent_review_answer", { id: 41, choice: "approve" });

    act(() => onEvent.onmessage({ agentReview: { ...request, id: 42 } }));
    act(() => button("Reject")?.click());
    expect(ipc).toHaveBeenCalledWith("terminal_agent_review_answer", { id: 42, choice: "reject" });

    act(() => onEvent.onmessage({ agentReview: { ...request, id: 43 } }));
    act(() => onEvent.onmessage({ connection: { state: "reconnecting", attempt: 1, attempts: 3 } }));
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(ipc).toHaveBeenCalledWith("terminal_agent_review_answer", { id: 43, choice: "unavailable" });
  } finally {
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
    container.remove();
    setSetting(agentAccessSetting, { enabled: false });
    setSetting(terminalSetting, terminalPrefs);
  }
});

it("pastes an uploaded image only into the initiating Host and exact shell", async () => {
  const paneId = "image-pane";
  const root = createRoot(document.createElement("div"));
  const terminal = new Terminal({ allowProposedApi: true });
  const peer = vi.fn();
  const broadcast = createBroadcast();
  broadcast.register("other-tab", "peer-pane", peer);
  broadcast.updateWorkspace(paneId, ["tab", "other-tab"], [paneId, "peer-pane"]);
  broadcast.toggle("window", "tab");
  const ipc = vi.mocked(invoke);
  let finishUpload!: (path: string) => void;
  const upload = new Promise<string>((resolve) => { finishUpload = resolve; });
  const uploaded = "/home/my user/.sshastra-clipboard/image-example.png";
  ipc.mockImplementation(async (command) => {
    if (command === "remote_terminal_open") return { id: 7, savedHost: true };
    if (command === "terminal_save_clipboard_image") return upload;
  });

  act(() => root.render(
    <BroadcastPaneContext.Provider value={{ broadcast, tabId: "tab", paneId }}>
      <RemoteTerminalView paneId={paneId} host={host} onEditHost={() => {}} onClose={() => {}} />
    </BroadcastPaneContext.Provider>,
  ));
  const view = vi.mocked(XtermView).mock.lastCall![0];
  let detach: (() => void) | undefined;
  try {
    await act(async () => { detach = view.attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    const { onEvent } = ipc.mock.calls.find(([command]) => command === "remote_terminal_open")![1] as {
      onEvent: { onmessage: (message: TerminalMessage) => void };
    };
    const paste = view.imagePasteRef!.current!();
    expect(ipc).toHaveBeenCalledWith("terminal_save_clipboard_image", {
      id: 7, host: { id: "prod", name: "Production" }, generation: 0,
    });
    expect(ipc.mock.calls.filter(([command]) => command === "terminal_write")).toEqual([]);
    act(() => onEvent.onmessage({ connection: { state: "reconnecting", attempt: 1, attempts: 3 } }));
    act(() => onEvent.onmessage({ connection: { state: "connected" } }));
    finishUpload(uploaded);
    await paste;
    expect(ipc.mock.calls.filter(([command]) => command === "terminal_write")).toEqual([]);

    await view.imagePasteRef!.current!();
    expect(ipc.mock.calls.filter(([command]) => command === "terminal_write")).toEqual([
      ["terminal_write", { id: 7, data: `'${uploaded}'`, generation: 1 }],
    ]);
    expect(peer).not.toHaveBeenCalled();
  } finally {
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
    ipc.mockImplementation(async (command) => command === "remote_terminal_open" ? { id: 7, savedHost: true } : undefined);
  }
});

it("leaves a running Broadcast when its Connection comes back, until the user rejoins it", async () => {
  const paneId = "rejoin-pane";
  const root = createRoot(document.createElement("div"));
  const terminal = new Terminal({ allowProposedApi: true });
  const broadcast = createBroadcast();
  const source = vi.fn();
  broadcast.register("tab", "source-pane", source);
  broadcast.updateWorkspace("source-pane", ["tab"], ["source-pane", paneId]);
  broadcast.toggle("tab", "tab");
  const ipc = vi.mocked(invoke);

  act(() => root.render(
    <BroadcastPaneContext.Provider value={{ broadcast, tabId: "tab", paneId }}>
      <RemoteTerminalView paneId={paneId} host={host} onEditHost={() => {}} onClose={() => {}} />
    </BroadcastPaneContext.Provider>,
  ));
  const view = vi.mocked(XtermView).mock.lastCall![0];
  let detach: (() => void) | undefined;
  try {
    await act(async () => { detach = view.attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    expect(isBroadcastRecipient(broadcast.store.getState(), paneId)).toBe(true);
    const { onEvent } = ipc.mock.calls.find(([command]) => command === "remote_terminal_open")![1] as {
      onEvent: { onmessage: (message: TerminalMessage) => void };
    };
    act(() => onEvent.onmessage({ connection: { state: "reconnecting", attempt: 1, attempts: 3 } }));
    act(() => onEvent.onmessage({ connection: { state: "connected" } }));
    expect(isBroadcastRecipient(broadcast.store.getState(), paneId)).toBe(false);
    expect(leftBroadcast(broadcast.store.getState(), paneId)).toBe(true);
    broadcast.capture("source-pane")!.send("ls");
    expect(ipc.mock.calls.filter(([command]) => command === "terminal_write")).toEqual([]);

    act(() => broadcast.rejoin(paneId));
    broadcast.capture("source-pane")!.send("ls");
    expect(ipc.mock.calls.filter(([command]) => command === "terminal_write")).toEqual([
      ["terminal_write", { id: 7, data: "ls", generation: 1 }],
    ]);
  } finally {
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
  }
});

it("stops a timed send when its Connection drops, rather than resuming it in the reconnected shell", async () => {
  const paneId = "timed-pane";
  const root = createRoot(document.createElement("div"));
  const terminal = new Terminal({ allowProposedApi: true });
  const broadcast = createBroadcast();
  broadcast.updateWorkspace(paneId, ["tab"], [paneId]);
  const ipc = vi.mocked(invoke);
  const writes = () => ipc.mock.calls.filter(([command]) => command === "terminal_write").map(([, args]) => args);

  act(() => root.render(
    <BroadcastPaneContext.Provider value={{ broadcast, tabId: "tab", paneId }}>
      <RemoteTerminalView paneId={paneId} host={host} onEditHost={() => {}} onClose={() => {}} />
    </BroadcastPaneContext.Provider>,
  ));
  const view = vi.mocked(XtermView).mock.lastCall![0];
  let detach: (() => void) | undefined;
  try {
    await act(async () => { detach = view.attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    const { onEvent } = ipc.mock.calls.find(([command]) => command === "remote_terminal_open")![1] as {
      onEvent: { onmessage: (message: TerminalMessage) => void };
    };
    const run = timedSends.start({ broadcast, paneIds: [paneId], text: "one\ntwo\nthree", intervalMs: 300 })!;
    await vi.waitFor(() => expect(writes()).toEqual([{ id: 7, data: "one\r", generation: 0 }]), { interval: 5 });
    act(() => onEvent.onmessage({ connection: { state: "reconnecting", attempt: 1, attempts: 3 } }));
    act(() => onEvent.onmessage({ connection: { state: "connected" } }));
    await expect(run.done).resolves.toMatchObject({ end: "targetsClosed", sent: 1 });
    expect(writes()).toEqual([{ id: 7, data: "one\r", generation: 0 }]);
  } finally {
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
  }
});

it("follows the File panel only on its own ready Terminal, even with Broadcast enabled", async () => {
  await startSettings({ load: async () => ({}), save: async () => undefined });
  const paneId = "files-pane";
  const root = createRoot(document.createElement("div"));
  const terminal = new Terminal({ allowProposedApi: true });
  const peerWrite = vi.fn();
  const broadcast = createBroadcast();
  broadcast.register("peer-tab", "peer-pane", peerWrite);
  broadcast.updateWorkspace(paneId, ["tab", "peer-tab"], [paneId, "peer-pane"]);
  broadcast.toggle("window", "tab");
  const ipc = vi.mocked(invoke);
  ipc.mockImplementation(async (command, args) => {
    if (command === "remote_terminal_open") return { id: 7, savedHost: true };
    if (command === "files_open") return 8;
    if (command === "files_list") {
      const { path } = args as { path: string };
      return { path: path === "" ? "/home/me" : path === "~/docs" ? "/home/me/docs" : path, entries: [] };
    }
  });
  const panel = fileBrowsers.get(paneId, host.id);
  const otherPanel = fileBrowsers.get("peer-pane", host.id);
  const hide = fileBrowsers.show(paneId, "connected");
  const hidePeer = fileBrowsers.show("peer-pane", "connected");
  let detach: (() => void) | undefined;

  try {
    act(() => root.render(
      <BroadcastPaneContext.Provider value={{ broadcast, tabId: "tab", paneId }}>
        <RemoteTerminalView paneId={paneId} host={host} onEditHost={() => {}} onClose={() => {}}
          onCwd={(path) => terminalCwds.report(paneId, path)} />
      </BroadcastPaneContext.Provider>,
    ));
    await act(async () => { detach = vi.mocked(XtermView).mock.calls[0]![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    const { onEvent } = ipc.mock.calls.find(([command]) => command === "remote_terminal_open")![1] as {
      onEvent: { onmessage: (message: TerminalMessage) => void };
    };
    const shell = (shellIntegration: ShellIntegrationEvent) => act(() => onEvent.onmessage({ shellIntegration }));
    const followCalls = () => ipc.mock.calls.filter(([command]) => command === "terminal_follow_file_directory");
    const navigate = (path: string) => act(async () => panel.getState().navigate(path));

    shell({ type: "availability", status: "available" });
    shell({ type: "promptStart", promptId: 1 });
    await navigate("/srv");
    expect(followCalls()).toEqual([]);

    act(() => setSetting(filesSetting, { ...filesSetting.defaults, terminalFollowsFilePanel: true }));
    await act(async () => otherPanel.getState().navigate("/other"));
    await navigate("~/docs");
    expect(followCalls()).toEqual([["terminal_follow_file_directory", { id: 7, promptId: 1, path: "/home/me/docs" }]]);
    expect(peerWrite).not.toHaveBeenCalled();
    await navigate("/soon-after");
    expect(followCalls()).toHaveLength(1);

    shell({ type: "commandStart", commandLine: null, trusted: true });
    await navigate("/busy");
    shell({ type: "commandEnd", exitCode: 0 });
    act(() => onEvent.onmessage({ cwd: "/home/me/docs" }));
    shell({ type: "promptStart", promptId: 2 });
    await act(async () => {});
    expect(panel.getState().path).toBe("/home/me/docs");
    expect(followCalls()).toHaveLength(1);

    act(() => terminal.input("unfinished draft", true));
    await navigate("/draft");
    expect(followCalls()).toHaveLength(1);

    act(() => onEvent.onmessage({ connection: { state: "reconnecting", attempt: 1, attempts: 3 } }));
    await navigate("/disconnected");
    act(() => onEvent.onmessage({ connection: { state: "connected" } }));
    shell({ type: "availability", status: "unsupported" });
    await navigate("/unsupported");
    shell({ type: "availability", status: "available" });
    shell({ type: "promptStart", promptId: 3 });
    act(() => setSetting(terminalSetting, { ...terminalSetting.defaults, shellIntegration: false }));
    await navigate("/disabled");
    expect(followCalls()).toHaveLength(1);
  } finally {
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
    hide();
    hidePeer();
    fileBrowsers.retain(new Set());
    terminalCwds.retain(new Set());
    ipc.mockImplementation(async (command) => command === "remote_terminal_open" ? { id: 7, savedHost: true } : undefined);
  }
});

it("shows progress for each hop and keeps the failed attempt visible until Reconnect", async () => {
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const container = document.createElement("div");
  const root = createRoot(container);
  const terminal = new Terminal({ allowProposedApi: true });
  act(() => root.render(<RemoteTerminalView paneId="pane" host={host} onEditHost={() => {}} onClose={() => {}} />));
  let detach: (() => void) | undefined;
  try {
    await act(async () => { detach = vi.mocked(XtermView).mock.calls[0]![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    const [, args] = vi.mocked(invoke).mock.calls.find(([command]) => command === "remote_terminal_open")!;
    const { onEvent, onPrompt } = args as {
      onEvent: { onmessage: (message: TerminalMessage) => void };
      onPrompt: { onmessage: (message: unknown) => void };
    };
    const connection = (state: ConnectionState) => act(() => {
      onEvent.onmessage({ connection: state });
      onPrompt.onmessage({ type: "reconnect", state });
    });
    const progress = (step: Partial<ConnectProgress>) => act(() => onPrompt.onmessage({
      type: "progress",
      progress: { elapsedMs: 0, method: null, stage: "reach", status: "running", ...step },
    }));
    const jump = { hostId: "jump", hostName: "Bastion", jumpHost: true };
    const target = { hostId: host.id, hostName: host.name, jumpHost: false };
    const jumpSteps = () => container.querySelector('ol[aria-label="Jump host: Bastion"]')?.textContent ?? "";
    const targetSteps = () => container.querySelector('ol[aria-label="Production"]')?.textContent ?? "";
    const reconnectButton = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Reconnect");

    connection({ state: "reconnecting", attempt: 1, attempts: 3 });
    expect(container.textContent).toContain("Reconnecting… try 1 of 3");
    progress(jump);
    expect(jumpSteps()).toContain("Reach serverIn progress");
    progress({ ...jump, status: "succeeded" });
    progress({ ...target, stage: "authenticate", method: "password", status: "failed" });
    expect(jumpSteps()).toContain("Reach serverComplete");
    expect(targetSteps()).toContain("Log in · passwordFailed");

    connection({ state: "reconnecting", attempt: 2, attempts: 3 });
    expect(container.textContent).toContain("Reconnecting… try 2 of 3");
    expect(jumpSteps()).toBe("");
    expect(targetSteps()).toContain("Log inPending");
    expect(reconnectButton()).toBeUndefined();

    progress({ ...jump, status: "failed" });
    connection({ state: "disconnected", reason: "Bastion is unreachable", reportReconnectFailure: true });
    expect(jumpSteps()).toContain("Reach serverFailed");
    expect(container.textContent).toContain("Bastion is unreachable");
    expect(invoke).toHaveBeenCalledWith("notification_show", {
      title: "Connection lost",
      body: "Could not reconnect to Production.",
    });
    act(() => reconnectButton()!.click());
    expect(invoke).toHaveBeenCalledWith("terminal_reconnect", { id: 7 });

    connection({ state: "reconnecting", attempt: 1, attempts: 1 });
    expect(jumpSteps()).toBe("");
    connection({ state: "connected" });
    expect(container.textContent).not.toContain("Disconnected");
  } finally {
    focus.mockRestore();
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
  }
});

it("opens a dropped Connection's details from the overlay, from the drop on, with stand-in addresses in privacy mode", async () => {
  await startSettings({ load: async () => ({ privacyMode: true }), save: async () => undefined });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const terminal = new Terminal({ allowProposedApi: true });
  act(() => root.render(<RemoteTerminalView paneId="details-pane" host={host} onEditHost={() => {}} onClose={() => {}} />));
  let detach: (() => void) | undefined;
  try {
    await act(async () => { detach = vi.mocked(XtermView).mock.calls[0]![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    const [, args] = vi.mocked(invoke).mock.calls.find(([command]) => command === "remote_terminal_open")!;
    const { onPrompt } = args as { onPrompt: { onmessage: (message: unknown) => void } };
    const send = (message: unknown) => act(() => onPrompt.onmessage(message));
    const button = (label: string) => [...document.querySelectorAll("button")].find((candidate) => candidate.textContent === label);
    const progress = { hostId: host.id, hostName: host.name, jumpHost: false, elapsedMs: 0, method: null, stage: "reach" };

    send({ type: "progress", progress: { ...progress, status: "running" } });
    send({ type: "reconnect", state: { state: "reconnecting", attempt: 1, attempts: 3 } });
    send({ type: "progress", progress: { ...progress, status: "failed", elapsedMs: 1500 } });
    send({ type: "reconnect", state: { state: "disconnected", reason: "prod.local refused the connection", reportReconnectFailure: false } });

    act(() => button("Connection details")!.click());
    const text = document.querySelector("pre")!.textContent!;
    expect(text).toContain("Connection details: Production");
    expect(text).toMatch(/Connection lost\. Reconnecting, try 1 of 3\n.*Production · Reach server: Failed \(1\.5 s\)\n.*Disconnected: host-[0-9a-f]{6}\.example\.com refused the connection/);
    // The first attempt belonged to the Connection that dropped.
    expect(text.match(/Reach server/g)).toHaveLength(1);
    expect(container.innerHTML).not.toContain("prod.local");
    const [standIn] = /host-[0-9a-f]{6}\.example\.com/.exec(text)!;
    expect(text).toContain(`Target: ${standIn}:22`);
    expect(document.querySelector('[role="status"]')!.textContent, "the overlay's reason").toContain(`${standIn} refused the connection`);

    await act(async () => button("Copy")!.click());
    expect(writeText).toHaveBeenCalledWith(text);
  } finally {
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
    container.remove();
    setSetting(privacyModeSetting, false);
  }
});

it("reports a long-running shell command only after that shell reports its exit status", async () => {
  await startSettings({
    load: async () => ({ notifications: { longCommandThresholdSeconds: 2 } }),
    save: async () => undefined,
  });
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
  const root = createRoot(document.createElement("div"));
  const terminal = new Terminal({ allowProposedApi: true });
  act(() => root.render(<RemoteTerminalView paneId="pane" host={host} onEditHost={() => {}} onClose={() => {}} />));
  let detach: (() => void) | undefined;

  try {
    await act(async () => { detach = vi.mocked(XtermView).mock.calls[0]![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    const [, args] = vi.mocked(invoke).mock.calls.find(([command]) => command === "remote_terminal_open")!;
    const { onEvent } = args as { onEvent: { onmessage: (message: TerminalMessage) => void } };
    const emit = (message: TerminalMessage) => act(() => onEvent.onmessage(message));
    const shell = (shellIntegration: ShellIntegrationEvent) => emit({ shellIntegration });
    const notifications = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "notification_show");

    shell({ type: "availability", status: "available" });
    shell({ type: "commandStart", commandLine: "sleep 3; false", trusted: true });
    clock.mockReturnValue(4_000);
    expect(notifications()).toEqual([]);
    shell({ type: "commandEnd", exitCode: 1 });
    expect(notifications()).toEqual([["notification_show", {
      title: "Command finished on Production",
      body: "sleep 3; false · Exit code 1",
    }]]);

    shell({ type: "commandStart", commandLine: "sleep 1", trusted: true });
    clock.mockReturnValue(5_000);
    shell({ type: "commandEnd", exitCode: 0 });
    expect(notifications()).toHaveLength(1);

    shell({ type: "commandStart", commandLine: "sleep 4", trusted: true });
    emit({ connection: { state: "reconnecting", attempt: 1, attempts: 3 } });
    emit({ connection: { state: "connected" } });
    shell({ type: "availability", status: "available" });
    clock.mockReturnValue(9_000);
    shell({ type: "commandEnd", exitCode: 0 });
    expect(notifications()).toHaveLength(1);

    shell({ type: "commandStart", commandLine: null, trusted: true });
    clock.mockReturnValue(12_000);
    shell({ type: "commandEnd", exitCode: 127 });
    expect(notifications().at(-1)).toEqual(["notification_show", {
      title: "Command finished on Production",
      body: "Exit code 127",
    }]);

    shell({ type: "commandStart", commandLine: "sleep 3", trusted: true });
    clock.mockReturnValue(15_000);
    focus.mockReturnValue(true);
    shell({ type: "commandEnd", exitCode: 0 });
    expect(notifications()).toHaveLength(2);

    focus.mockReturnValue(false);
    shell({ type: "commandStart", commandLine: "exit", trusted: true });
    clock.mockReturnValue(18_000);
    emit({ exitCode: 0 });
    expect(notifications()).toHaveLength(2);
  } finally {
    focus.mockRestore();
    clock.mockRestore();
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
  }
});

it("acknowledges the output it has written to its remote Terminal", async () => {
  const root = createRoot(document.createElement("div"));
  const terminal = new Terminal({ allowProposedApi: true });
  const ipc = vi.mocked(invoke);
  ipc.mockImplementation(async (command) => command === "remote_terminal_open" ? { id: 7, savedHost: true } : undefined);
  act(() => root.render(
    <RemoteTerminalView paneId="ack-pane" host={host} onEditHost={() => {}} onClose={() => {}} />,
  ));
  let detach: (() => void) | undefined;
  try {
    await act(async () => { detach = vi.mocked(XtermView).mock.lastCall![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    const { onEvent } = ipc.mock.calls.find(([command]) => command === "remote_terminal_open")![1] as {
      onEvent: { onmessage: (message: TerminalMessage) => void };
    };
    const chunk = Array.from(new TextEncoder().encode("y".repeat(20 * 1024)));
    onEvent.onmessage(chunk);
    onEvent.onmessage(chunk);
    // The second chunk is merged into the write after the merge window.
    await new Promise((resolve) => setTimeout(resolve, 30));
    await new Promise<void>((resolve) => terminal.write("", resolve));
    await act(async () => { await ipc.mock.results.find((_, i) => ipc.mock.calls[i]![0] === "remote_terminal_open")!.value; });
    expect(ipc.mock.calls.filter(([command]) => command === "terminal_output_ack"))
      .toEqual([["terminal_output_ack", { id: 7, bytes: 40 * 1024 }]]);
  } finally {
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
  }
});

async function openWithScreen(paneId: string) {
  const root = createRoot(document.createElement("div"));
  const terminal = new Terminal({ cols: 40, rows: 4, allowProposedApi: true });
  const writes: string[] = [];
  const write = terminal.write.bind(terminal);
  vi.spyOn(terminal, "write").mockImplementation((data, callback) => {
    writes.push(typeof data === "string" ? data : new TextDecoder().decode(data));
    write(data, callback);
  });
  const ipc = vi.mocked(invoke);
  ipc.mockImplementation(async (command) => command === "remote_terminal_open" ? { id: 7, savedHost: true } : undefined);
  act(() => root.render(<RemoteTerminalView paneId={paneId} host={host} onEditHost={() => {}} onClose={() => {}} />));
  let detach: (() => void) | undefined;
  await act(async () => { detach = vi.mocked(XtermView).mock.lastCall![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
  const { onEvent } = ipc.mock.calls.find(([command]) => command === "remote_terminal_open")![1] as {
    onEvent: { onmessage: (message: TerminalMessage) => void };
  };
  // Output writes only, not the zero-length writes that sequence screen work.
  const outputWrites = () => writes.filter((data) => data.length > 0);
  const acks = () => ipc.mock.calls.filter(([command]) => command === "terminal_output_ack").map(([, args]) => args);
  const settled = async () => {
    // Merge windows follow one another, each opened when the last one ends. On a busy machine
    // they end late, so each wait starts only once the one before it has run.
    for (let window = 0; window < 3; window++) {
      await new Promise((resolve) => setTimeout(resolve, OUTPUT_MERGE_MS + 2));
    }
    await new Promise<void>((resolve) => terminal.write("", resolve));
  };
  const close = () => act(() => {
    detach?.();
    terminal.dispose();
    root.unmount();
  });
  return { terminal, send: (text: string) => onEvent.onmessage(Array.from(new TextEncoder().encode(text))),
    message: onEvent.onmessage, outputWrites, acks, settled, close };
}

it("writes the first output after a quiet spell at once and merges the output that follows it", async () => {
  const screen = await openWithScreen("merge-pane");
  try {
    screen.send("one ");
    expect(screen.outputWrites()).toEqual(["one "]);
    screen.send("two ");
    screen.send("three");
    expect(screen.outputWrites()).toEqual(["one "]);
    await screen.settled();
    expect(screen.outputWrites()).toEqual(["one ", "two three"]);
    expect(screen.terminal.buffer.active.getLine(0)!.translateToString(true)).toBe("one two three");

    screen.send("!");
    expect(screen.outputWrites()).toEqual(["one ", "two three", "!"]);
  } finally {
    screen.close();
  }
});

it("acknowledges exactly the bytes it wrote to the screen", async () => {
  const screen = await openWithScreen("merged-ack-pane");
  try {
    const chunk = "z".repeat(1024);
    for (let i = 0; i < 40; i++) screen.send(chunk);
    await screen.settled();
    const written = screen.outputWrites().reduce((total, data) => total + data.length, 0);
    expect(written).toBe(40 * 1024);
    expect(screen.outputWrites()).toHaveLength(2);
    expect(screen.acks()).toEqual([{ id: 7, bytes: 40 * 1024 }]);
  } finally {
    screen.close();
  }
});

it("puts merged output on the screen before the exit message", async () => {
  const screen = await openWithScreen("merge-exit-pane");
  try {
    screen.send("first ");
    screen.send("last");
    act(() => screen.message({ exitCode: 0 }));
    expect(screen.outputWrites().slice(0, 2)).toEqual(["first ", "last"]);
    expect(screen.outputWrites()).toHaveLength(3);
  } finally {
    screen.close();
  }
});

it("keeps writing and acknowledging output while its window is hidden", async () => {
  const screen = await openWithScreen("hidden-pane");
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  try {
    const chunk = "h".repeat(16 * 1024);
    screen.send(chunk);
    screen.send(chunk);
    // Nothing waits on a merge timer, which a hidden window may never run.
    expect(screen.outputWrites()).toHaveLength(2);
    await new Promise<void>((resolve) => screen.terminal.write("", resolve));
    expect(screen.acks()).toEqual([{ id: 7, bytes: 32 * 1024 }]);
  } finally {
    visibility.mockRestore();
    screen.close();
  }
});

it("tells its tab while a sign-in question waits for an answer", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const terminal = new Terminal({ allowProposedApi: true });
  let detach: (() => void) | undefined;
  act(() => root.render(<RemoteTerminalView paneId="asking" host={host} active={false} onEditHost={() => {}} onClose={() => {}} />));
  try {
    await act(async () => { detach = vi.mocked(XtermView).mock.calls.at(-1)![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    const [, args] = vi.mocked(invoke).mock.calls.find(([command]) => command === "remote_terminal_open")!;
    const { onPrompt } = args as { onPrompt: { onmessage: (message: unknown) => void } };
    expect(paneSignals.get("asking")?.needsInput).toBeFalsy();

    await act(async () => onPrompt.onmessage({ type: "password", id: 4, host: "example.com", user: "deploy", retry: false, canSave: false }));
    expect(paneSignals.get("asking")?.needsInput).toBe(true);
  } finally {
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
  }
  expect(paneSignals.get("asking")?.needsInput).toBeFalsy();
});

it("notifies for its tab's own settings and points the notification at the tab", async () => {
  await startSettings({ load: async () => ({}), save: async () => undefined });
  const focused = true;
  const activity = createTabActivity({ windowFocused: () => focused });
  activity.updateWorkspace("other", ["other", "work"], new Map([["work", { finish: true, output: true }]]));
  const focus = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
  const root = createRoot(document.createElement("div"));
  const terminal = new Terminal({ allowProposedApi: true });
  act(() => root.render(
    <TabActivityContext.Provider value={{ activity, tabId: "work" }}>
      <RemoteTerminalView paneId="watched" host={host} active={false} onEditHost={() => {}} onClose={() => {}} />
    </TabActivityContext.Provider>,
  ));
  let detach: (() => void) | undefined;
  try {
    await act(async () => { detach = vi.mocked(XtermView).mock.calls.at(-1)![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    const [, args] = vi.mocked(invoke).mock.calls.find(([command]) => command === "remote_terminal_open")!;
    const { onEvent } = args as { onEvent: { onmessage: (message: TerminalMessage) => void } };
    const emit = (message: TerminalMessage) => act(() => onEvent.onmessage(message));
    const notifications = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "notification_show");

    // A short command in a hidden tab of the focused window: the tab's setting wins over the threshold.
    emit({ shellIntegration: { type: "availability", status: "available" } });
    emit({ shellIntegration: { type: "commandStart", commandLine: "ls", trusted: true } });
    clock.mockReturnValue(1_200);
    emit({ shellIntegration: { type: "commandEnd", exitCode: 0 } });
    expect(notifications()).toEqual([["notification_show", {
      title: "Command finished on Production",
      body: "ls · Exit code 0",
      tab: "work",
      whileFocused: true,
    }]]);

    emit(Array.from(new TextEncoder().encode("line 1\r\n")));
    emit(Array.from(new TextEncoder().encode("line 2\r\n")));
    expect(notifications().slice(1)).toEqual([["notification_show", {
      title: "New output on Production",
      body: "Output arrived while you were away from this tab.",
      tab: "work",
      whileFocused: true,
    }]]);

    // Shown in the focused window: nothing.
    activity.updateWorkspace("work", ["other", "work"], new Map([["work", { finish: true, output: true }]]));
    emit({ shellIntegration: { type: "commandStart", commandLine: "ls", trusted: true } });
    emit({ shellIntegration: { type: "commandEnd", exitCode: 0 } });
    emit(Array.from(new TextEncoder().encode("line 3\r\n")));
    expect(notifications()).toHaveLength(2);
  } finally {
    focus.mockRestore();
    clock.mockRestore();
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
  }
});

it("notifies when a Trigger for its Host fires, unless the tab is in view", async () => {
  await startSettings({
    load: async () => ({
      triggers: {
        rules: [
          { id: "deploy", name: "Deploy failed", pattern: "deploy failed", kind: "text", enabled: true,
            scope: { type: "hosts", hostIds: [host.id] }, action: { type: "notify" }, cooldownSeconds: 0 },
          { id: "elsewhere", name: "Elsewhere", pattern: "deploy", kind: "text", enabled: true,
            scope: { type: "hosts", hostIds: ["another-host"] }, action: { type: "notify" }, cooldownSeconds: 0 },
        ],
      },
    }),
    save: async () => undefined,
  });
  const activity = createTabActivity({ windowFocused: () => true });
  activity.updateWorkspace("other", ["other", "work"], new Map());
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const root = createRoot(document.createElement("div"));
  const terminal = new Terminal({ allowProposedApi: true });
  act(() => root.render(
    <TabActivityContext.Provider value={{ activity, tabId: "work" }}>
      <RemoteTerminalView paneId="triggered" host={host} active={false} onEditHost={() => {}} onClose={() => {}} />
    </TabActivityContext.Provider>,
  ));
  let detach: (() => void) | undefined;
  try {
    await act(async () => { detach = vi.mocked(XtermView).mock.calls.at(-1)![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    const [, args] = vi.mocked(invoke).mock.calls.find(([command]) => command === "remote_terminal_open")!;
    const { onEvent } = args as { onEvent: { onmessage: (message: TerminalMessage) => void } };
    const notifications = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "notification_show");
    const output = async (text: string) => {
      act(() => onEvent.onmessage(Array.from(new TextEncoder().encode(text))));
      await act(() => new Promise<void>((resolve) => terminal.write("", resolve)));
    };

    await output("step 1 ok\r\nstep 2: \x1b[31mdeploy failed\x1b[0m (exit 1)\r\n");
    expect(notifications()).toEqual([["notification_show", {
      title: "Deploy failed on Production",
      body: "step 2: deploy failed (exit 1)",
      tab: "work",
      whileFocused: true,
    }]]);

    activity.updateWorkspace("work", ["other", "work"], new Map());
    await output("deploy failed again\r\n");
    expect(notifications()).toHaveLength(1);
  } finally {
    focus.mockRestore();
    act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
  }
});

describe("a Trigger that types text", () => {
  const confirm = {
    id: "confirm", name: "Confirm", pattern: "Continue? [y/N]", kind: "text" as const, enabled: true,
    scope: { type: "all" as const }, action: { type: "send" as const, text: "y", enter: true }, cooldownSeconds: 0,
  };
  let clock: { mockRestore(): void };
  let now = 1_000;

  beforeEach(() => {
    setSetting(triggerApprovalSetting, { decisions: [] });
    setSetting(triggerSetting, { rules: [confirm] });
    clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  });
  afterEach(() => {
    clock.mockRestore();
    setSetting(triggerSetting, { rules: [] });
    setSetting(triggerApprovalSetting, { decisions: [] });
  });

  async function view(broadcast?: ReturnType<typeof createBroadcast>, browse = notBrowsing) {
    const paneId = "send-pane";
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const terminal = new Terminal({ allowProposedApi: true });
    const pane = <RemoteTerminalView paneId={paneId} host={host} onEditHost={() => {}} onClose={() => {}} />;
    act(() => root.render(<>
      <TriggerSendDialog />
      {broadcast ? <BroadcastPaneContext.Provider value={{ broadcast, tabId: "tab", paneId }}>{pane}</BroadcastPaneContext.Provider> : pane}
    </>));
    let detach: (() => void) | undefined;
    await act(async () => { detach = vi.mocked(XtermView).mock.calls.at(-1)![0].attach(terminal, { hover() {} }, browse, () => {}); });
    const [, args] = vi.mocked(invoke).mock.calls.find(([command]) => command === "remote_terminal_open")!;
    const { onEvent } = args as { onEvent: { onmessage: (message: TerminalMessage) => void } };
    return {
      paneId,
      emit: (message: TerminalMessage) => act(() => onEvent.onmessage(message)),
      output: async (text: string) => {
        now += 5_000;
        act(() => onEvent.onmessage(Array.from(new TextEncoder().encode(text))));
        // Output soon after a write waits for the merge window.
        await act(() => new Promise((resolve) => setTimeout(resolve, OUTPUT_MERGE_MS * 2)));
        await act(() => new Promise<void>((resolve) => terminal.write("", resolve)));
        await act(async () => {});
      },
      writes: () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "terminal_write").map(([, args]) => (args as { data: string }).data),
      dialog: () => document.body.querySelector('[role="dialog"]'),
      button: (text: string) => [...document.body.querySelectorAll("button")].find((item) => item.textContent === text)!,
      cleanUp: () => act(() => {
        detach?.();
        terminal.dispose();
        root.unmount();
        container.remove();
      }),
    };
  }

  it("asks on its first firing for the Host, then sends without asking", async () => {
    const screen = await view();
    try {
      await screen.output("Continue? [y/N] ");
      expect(screen.dialog()?.textContent).toContain("Production");
      expect(screen.dialog()?.querySelector("code")?.textContent).toBe("y");
      expect(screen.writes()).toEqual([]);

      act(() => screen.button("Allow and send").click());
      await act(async () => {});
      expect(screen.dialog()).toBeNull();
      expect(screen.writes()).toEqual(["y\r"]);

      await screen.output("y\r\nContinue? [y/N] ");
      expect(screen.dialog()).toBeNull();
      expect(screen.writes()).toEqual(["y\r", "y\r"]);
    } finally {
      screen.cleanUp();
    }
  });

  it("stays quiet once refused, until the Trigger is edited", async () => {
    const screen = await view();
    try {
      await screen.output("Continue? [y/N] ");
      act(() => screen.button("Don't send").click());
      await act(async () => {});
      await screen.output("\r\nContinue? [y/N] ");
      expect(screen.dialog()).toBeNull();
      expect(screen.writes()).toEqual([]);

      setSetting(triggerSetting, { rules: [{ ...confirm, action: { type: "send", text: "yes", enter: true } }] });
      await screen.output("\r\nContinue? [y/N] ");
      expect(screen.dialog()?.querySelector("code")?.textContent).toBe("yes");
      act(() => screen.button("Allow and send").click());
      await act(async () => {});
      expect(screen.writes()).toEqual(["yes\r"]);
    } finally {
      screen.cleanUp();
    }
  });

  it("never sends while the Terminal is in a Broadcast, or to a line that asks for a password", async () => {
    setSetting(triggerSetting, { rules: [confirm, { ...confirm, id: "sudo", name: "Sudo", pattern: "password for" }] });
    setSetting(triggerApprovalSetting, { decisions: [] });
    const broadcast = createBroadcast();
    const screen = await view(broadcast);
    try {
      broadcast.register("tab", "peer-pane", vi.fn());
      broadcast.updateWorkspace(screen.paneId, ["tab"], [screen.paneId, "peer-pane"]);
      act(() => broadcast.toggle("tab", "tab"));
      await screen.output("Continue? [y/N] ");
      expect(screen.dialog()).toBeNull();
      expect(screen.writes()).toEqual([]);

      act(() => broadcast.stop());
      await screen.output("\r\n[sudo] password for deploy: ");
      expect(screen.dialog()).toBeNull();
      expect(screen.writes()).toEqual([]);
    } finally {
      screen.cleanUp();
    }
  });

  it("types nothing into a Terminal in browse mode: no Trigger, no Broadcast from a peer", async () => {
    const browse = { active: true, onChange: () => ({ dispose() {} }) };
    const broadcast = createBroadcast();
    const screen = await view(broadcast, browse);
    try {
      await screen.output("Continue? [y/N] ");
      expect(screen.dialog()).toBeNull();

      // A peer's Broadcast reaches this Terminal through the writer it registered.
      broadcast.register("tab", "peer-pane", vi.fn());
      broadcast.updateWorkspace("peer-pane", ["tab"], [screen.paneId, "peer-pane"]);
      act(() => broadcast.toggle("tab", "tab"));
      broadcast.capture("peer-pane")!.send("ls\r");
      await broadcast.captureInput("peer-pane")!.send("uptime", true);
      await act(async () => {});
      expect(screen.writes()).toEqual([]);

      browse.active = false;
      broadcast.capture("peer-pane")!.send("ls\r");
      await act(async () => {});
      expect(screen.writes()).toEqual(["ls\r"]);
    } finally {
      screen.cleanUp();
    }
  });

  it("types at a shell prompt with a leading space, which keeps it out of Command history", async () => {
    setSetting(triggerSetting, { rules: [{ ...confirm, pattern: "build finished", action: { type: "send", text: "make deploy", enter: true } }] });
    const screen = await view();
    try {
      screen.emit({ shellIntegration: { type: "availability", status: "available" } });
      await screen.output("build finished\r\n$ ");
      screen.emit({ shellIntegration: { type: "promptStart", promptId: 1 } });
      act(() => screen.button("Allow and send").click());
      await act(async () => {});
      expect(screen.writes()).toEqual([" make deploy\r"]);
    } finally {
      screen.cleanUp();
    }
  });
});

describe("a Durable Terminal", () => {
  const saved = { id: "0123456789abcdef", from: 512 };

  /** Renders a remote Terminal and hands back its event channel and its screen. */
  async function open(props: Partial<Parameters<typeof RemoteTerminalView>[0]> = {}) {
    const container = document.createElement("div");
    const root = createRoot(container);
    const terminal = new Terminal({ allowProposedApi: true });
    act(() => root.render(
      <RemoteTerminalView paneId="durable-pane" host={host} onEditHost={() => {}} onClose={() => {}} {...props} />,
    ));
    let detach: (() => void) | undefined;
    await act(async () => { detach = vi.mocked(XtermView).mock.calls.at(-1)![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
    const [, args] = vi.mocked(invoke).mock.calls.find(([command]) => command === "remote_terminal_open")!;
    const { onEvent, onPrompt } = args as {
      onEvent: { onmessage: (message: TerminalMessage) => void };
      onPrompt: { onmessage: (message: unknown) => void };
    };
    const emit = (message: TerminalMessage) => act(() => onEvent.onmessage(message));
    const connection = (state: ConnectionState) => act(() => {
      onEvent.onmessage({ connection: state });
      onPrompt.onmessage({ type: "reconnect", state });
    });
    const output = async (text: string) => {
      emit(Array.from(new TextEncoder().encode(text)));
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, OUTPUT_MERGE_MS * 2)));
      await act(() => new Promise<void>((resolve) => terminal.write("", resolve)));
    };
    const screen = () => Array.from({ length: terminal.buffer.active.length },
      (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? "").join("\n");
    const close = () => act(() => {
      detach?.();
      terminal.dispose();
      root.unmount();
    });
    return { args, container, terminal, emit, connection, output, screen, close };
  }

  it("attaches to the pane's saved Durable Terminal, and the pane keeps the one its shell reports until it ends", async () => {
    const onDurable = vi.fn();
    const view = await open({ durable: saved, onDurable });
    try {
      expect(view.args).toMatchObject({ durable: saved });
      view.emit({ durable: { id: "fedcba9876543210", from: 7 } });
      expect(onDurable).toHaveBeenLastCalledWith({ id: "fedcba9876543210", from: 7 });
      view.emit({ exitCode: 3 });
      expect(onDurable).toHaveBeenLastCalledWith(undefined, true);
    } finally {
      view.close();
    }
  });

  it("comes back to the same shell: its modes, its running command and Shell integration carry on", async () => {
    await startSettings({
      load: async () => ({ notifications: { longCommandThresholdSeconds: 2 } }),
      save: async () => undefined,
    });
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const view = await open();
    const notifications = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "notification_show");
    try {
      view.emit({ durable: saved });
      view.emit({ shellIntegration: { type: "availability", status: "available" } });
      await view.output("\x1b[?2004h$ ");
      view.emit({ shellIntegration: { type: "commandStart", commandLine: "make", trusted: true } });
      view.connection({ state: "reconnecting", attempt: 1, attempts: 3 });
      expect(view.container.textContent).toContain("Reconnecting… try 1 of 3");
      view.connection({ state: "resumed" });
      expect(view.container.textContent).not.toContain("Reconnecting");
      await view.output("");
      // No reset written for a new shell: bracketed paste is still on.
      expect(view.terminal.modes.bracketedPasteMode).toBe(true);
      clock.mockReturnValue(9_000);
      view.emit({ shellIntegration: { type: "commandEnd", exitCode: 0 } });
      expect(notifications()).toEqual([["notification_show", {
        title: "Command finished on Production",
        body: "make · Exit code 0",
      }]]);
    } finally {
      focus.mockRestore();
      clock.mockRestore();
      view.close();
    }
  });

  it("says on the screen which text stopped the post-login commands", async () => {
    const view = await open();
    view.emit({ loginCommandsStopped: "Password:\u001b[2J" });
    await view.output("$ ");
    expect(view.screen()).toContain("Post-login commands stopped: “Password: [2J” did not appear within 30 seconds");
  });

  it("says on the screen which environment variables the server refused", async () => {
    const view = await open();
    try {
      view.emit({ environmentRefused: ["LANG", "DEPLOY_ENV"] });
      await view.output("$ ");
      expect(view.screen()).toContain("Environment variables refused by the server: LANG, DEPLOY_ENV");
    } finally {
      view.close();
    }
  });

  it("says on the screen that no X server answers", async () => {
    const view = await open();
    try {
      view.emit({ x11Unavailable: { reason: "noServer", display: "127.0.0.1:6000" } });
      await view.output("$ ");
      expect(view.screen().replace(/\s+/g, " ")).toContain("No X server answers at 127.0.0.1:6000.");
    } finally {
      view.close();
    }
  });

  it("shows the output a restarted app replays without notifying again, and marks output that is missing", async () => {
    await startSettings({
      load: async () => ({ notifications: { longCommandThresholdSeconds: 2 } }),
      save: async () => undefined,
    });
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const view = await open({ durable: saved });
    const notifications = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "notification_show");
    try {
      view.emit({ durable: saved });
      view.emit({ replaying: true });
      view.emit({ outputGap: 4096 });
      view.emit({ shellIntegration: { type: "availability", status: "available" } });
      view.emit({ shellIntegration: { type: "commandStart", commandLine: "make", trusted: true } });
      await view.output("built while away\r\n");
      clock.mockReturnValue(9_000);
      view.emit({ shellIntegration: { type: "commandEnd", exitCode: 0 } });
      view.emit({ replaying: false });
      await view.output("$ ");
      expect(notifications()).toEqual([]);
      expect(view.screen()).toContain("Some output is missing here");
      expect(view.screen()).toContain("built while away");

      view.emit({ shellIntegration: { type: "commandStart", commandLine: "make", trusted: true } });
      clock.mockReturnValue(15_000);
      view.emit({ shellIntegration: { type: "commandEnd", exitCode: 0 } });
      expect(notifications()).toHaveLength(1);
    } finally {
      focus.mockRestore();
      clock.mockRestore();
      view.close();
    }
  });
});

describe("tmux view", () => {
  it("says so while tmux runs in control mode and detaches tmux, except in browse mode", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const terminal = new Terminal({ allowProposedApi: true });
    const ipc = vi.mocked(invoke);
    act(() => root.render(<RemoteTerminalView paneId="tmux-pane" host={host} onEditHost={() => {}} onClose={() => {}} />));
    let detach: (() => void) | undefined;
    const browse = { active: false, onChange: () => ({ dispose() {} }) };
    try {
      await act(async () => { detach = vi.mocked(XtermView).mock.lastCall![0].attach(terminal, { hover() {} }, browse, () => {}); });
      const { onEvent } = ipc.mock.calls.find(([command]) => command === "remote_terminal_open")![1] as {
        onEvent: { onmessage: (message: TerminalMessage) => void };
      };
      const emit = (message: TerminalMessage) => act(() => onEvent.onmessage(message));
      const detachButton = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Detach");
      const detaches = () => ipc.mock.calls.filter(([command, args]) =>
        command === "terminal_tmux_command" && (args as { command: string }).command === "detach-client");
      expect(detachButton()).toBeUndefined();

      emit({ tmux: { type: "entered" } });
      expect(container.textContent).toContain("tmux view: tmux runs in control mode in this Terminal");
      browse.active = true;
      act(() => detachButton()!.click());
      expect(detaches()).toEqual([]);
      browse.active = false;
      act(() => detachButton()!.click());
      expect(detaches()).toEqual([["terminal_tmux_command", { id: 7, command: "detach-client" }]]);

      emit({ tmux: { type: "left", reason: "exited", message: null } });
      expect(detachButton()).toBeUndefined();
      emit({ tmux: { type: "entered" } });
      emit({ tmux: { type: "left", reason: "connectionLost" } });
      expect(detachButton()).toBeUndefined();
    } finally {
      act(() => {
        detach?.();
        terminal.dispose();
        root.unmount();
      });
    }
  });

  it("gives the workspace tmux's windows, its panes their output, and takes them back once tmux view ends", async () => {
    const root = createRoot(document.createElement("div"));
    const terminal = new Terminal({ allowProposedApi: true });
    const ipc = vi.mocked(invoke);
    ipc.mockImplementation(async (command, args) => {
      if (command === "remote_terminal_open") return { id: 7, savedHost: true };
      if (command === "terminal_tmux_command" && (args as { command: string }).command === LIST_WINDOWS) {
        return { ok: true, lines: ["@1 1 %2 c0de,80x24,0,0{40x24,0,0,2,39x24,41,0,3}  bash"] };
      }
      return undefined;
    });
    const changes: TmuxWorkspaceChange[] = [];
    act(() => root.render(<RemoteTerminalView paneId="gateway" host={host} onEditHost={() => {}} onClose={() => {}}
      onTmux={(change) => changes.push(change)} />));
    let detach: (() => void) | undefined;
    try {
      await act(async () => { detach = vi.mocked(XtermView).mock.lastCall![0].attach(terminal, { hover() {} }, notBrowsing, () => {}); });
      const { onEvent } = ipc.mock.calls.find(([command]) => command === "remote_terminal_open")![1] as {
        onEvent: { onmessage: (message: TerminalMessage) => void };
      };
      await act(async () => { onEvent.onmessage({ tmux: { type: "entered" } }); });
      expect(changes[0]).toEqual({ type: "view", active: true });
      expect(changes[1]).toMatchObject({ type: "windows", current: 1, windows: [{ id: 1, name: "bash", activePane: 2 }] });

      act(() => onEvent.onmessage({ tmux: { type: "notification", notification: { type: "windowRenamed", window: 1, name: "vim" } } }));
      expect(changes.at(-1)).toMatchObject({ type: "windows", windows: [{ id: 1, name: "vim" }] });

      // A pane's output goes to its screen; the Terminal's own screen gets none of it.
      const drawn: string[] = [];
      tmuxViews.get("gateway")!.attach(2, {
        write: (data, done) => { drawn.push(new TextDecoder().decode(data)); done(); },
        restore: (data, done) => { drawn.push(`history ${new TextDecoder().decode(data)}`); done(); },
      });
      act(() => onEvent.onmessage({ tmuxOutput: { pane: 2, data: btoa("$ ls\r\n") } }));
      act(() => onEvent.onmessage({ tmuxHistory: { pane: 2, data: btoa("\x1bc$ ") } }));
      expect(drawn).toEqual(["$ ls\r\n", "history \x1bc$ "]);
      await new Promise<void>((resolve) => terminal.write("", resolve));
      expect(screenText(terminal)).not.toContain("ls");
      // Each pane's history was asked for, one after the other, once its window was listed.
      expect(ipc.mock.calls.filter(([command]) => command === "terminal_tmux_history").map(([, args]) => args))
        .toEqual([{ id: 7, pane: 2 }, { id: 7, pane: 3 }]);

      const session = { socket: "/tmp/tmux-1000/default", server: 42, session: 0, created: 1_700_000_000 };
      act(() => onEvent.onmessage({ tmux: { type: "session", session } }));
      expect(changes.at(-1)).toEqual({ type: "session", session });

      act(() => onEvent.onmessage({ tmux: { type: "left", reason: "connectionLost" } }));
      expect(changes.at(-1)).toEqual({ type: "view", active: false, resumable: true });
      expect(tmuxViews.get("gateway")).toBeUndefined();

      // The new shell found no such session: the Terminal says so and forgets it.
      act(() => onEvent.onmessage({ tmux: { type: "notResumed" } }));
      await new Promise<void>((resolve) => terminal.write("", resolve));
      expect(screenText(terminal)).toContain("tmux view did not come back");
      expect(changes.at(-1)).toEqual({ type: "session", session: undefined });
    } finally {
      act(() => {
        detach?.();
        terminal.dispose();
        root.unmount();
      });
    }
  });
});
