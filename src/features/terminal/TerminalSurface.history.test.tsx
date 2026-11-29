import { invoke } from "@tauri-apps/api/core";
import { Terminal } from "@xterm/xterm";
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { startI18n } from "@/i18n";
import { listCommandHistory, watchCommandHistory, type HistoryEntry } from "@/lib/ipc/command-history";
import { openExternalUrl, writeClipboardText } from "@/lib/ipc/system";
import type { TerminalEvent, TerminalSize } from "@/lib/ipc/terminal";
import { getSetting, setSetting } from "@/lib/storage";
import { ThemeContext } from "@/theme/theme-context";
import { appearanceSetting } from "@/theme/theme";
import { appThemes } from "@/theme/themes";
import { CommandOutline } from "./CommandOutline";
import { OUTPUT_MERGE_MS } from "./output-merge";
import { RESIZE_SEND_MS } from "./terminal-resize";
import { TerminalSurface } from "./TerminalSurface";
import { terminalSetting } from "./terminal-prefs";

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
vi.mock("@tauri-apps/api/core", { spy: true });
vi.mock("@/lib/ipc/command-history", { spy: true });
vi.mock("@/lib/ipc/system", { spy: true });
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    onContextLoss() {}
    activate() { throw new Error("WebGL unavailable in jsdom"); }
    dispose() {}
  },
}));

beforeAll(startI18n);

type Open = (size: TerminalSize, onEvent: (event: TerminalEvent) => void) => Promise<number>;

/** Command history entries used once each, newest first. */
const saved = (...commands: string[]): HistoryEntry[] =>
  commands.map((command, index) => ({ command, count: 1, lastUsed: Date.now() - index * 1000 }));

async function mount(
  history: Promise<string[]> = Promise.resolve(["echo saved command"]), completionList = false, beside?: ReactNode,
  open: Open = async () => 42,
  surface: Partial<ComponentProps<typeof TerminalSurface>> = {},
) {
  const original = getSetting(terminalSetting);
  setSetting(terminalSetting, { ...original, commandHistory: !completionList, completionList });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__TAURI_INTERNALS__", { transformCallback: () => 12 });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ addListener() {}, removeListener() {} }));
  // jsdom has no canvas; the scrollbar's overview ruler needs a context to draw Command marks on.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    if (!this.classList.contains("xterm-decoration-overview-ruler")) return null;
    return { clearRect() {}, fillRect() {} } as unknown as CanvasRenderingContext2D;
  } as never);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(32 * 8);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(10);
  const openXterm = vi.spyOn(Terminal.prototype, "open");
  vi.mocked(invoke).mockResolvedValue(undefined);
  vi.mocked(listCommandHistory).mockReturnValue(history.then((commands) => saved(...commands)));
  let historyChanged: (() => void) | undefined;
  vi.mocked(watchCommandHistory).mockImplementation((_host, refresh) => {
    historyChanged = refresh;
    queueMicrotask(refresh);
    return () => { historyChanged = undefined; };
  });
  let emit!: (event: TerminalEvent) => void;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => root.render(
    <ThemeContext.Provider value={{
      theme: appThemes.light,
      settings: appearanceSetting.defaults,
      setTheme() {}, setLightTheme() {}, setDarkTheme() {}, setZoom() {}, setFontFamily() {}, preview() {},
    }}>
      <TooltipProvider>
        <TerminalSurface paneId="pane" host={{ id: "host", name: "Test Host" }} label="Test Host" historyHostId="host"
          open={(size, onEvent) => { emit = onEvent; return open(size, onEvent); }} {...surface} />
        {beside}
      </TooltipProvider>
    </ThemeContext.Provider>,
  ));
  const terminal = openXterm.mock.contexts[0];
  if (!(terminal instanceof Terminal)) throw new Error("Terminal did not open");
  const output = (text: string) => emit({ type: "output", data: new TextEncoder().encode(text) });
  const bytes = () => vi.mocked(invoke).mock.calls.flatMap(([command, args]) => command === "terminal_write" ? [args] : []);
  const key = (key: string, number: number, init?: KeyboardEventInit) => {
    act(() => terminal.textarea!.dispatchEvent(new KeyboardEvent("keydown", {
      key, keyCode: number, bubbles: true, cancelable: true, ...init,
    })));
  };
  const ghost = () => container.querySelector(".terminal-history-suggestion")?.textContent;
  const shellText = () => terminal.buffer.active.getLine(terminal.buffer.active.cursorY)?.translateToString(true);
  const receive = (text: string) => act(async () => {
    output(text);
    // Output close behind earlier output waits for the merged write.
    await new Promise((resolve) => setTimeout(resolve, OUTPUT_MERGE_MS * 2));
    await new Promise<void>((resolve) => terminal.write("", resolve));
  });
  const prompt = (verified = true, cwd?: string) => act(async () => {
    emit({ type: "shellIntegration", event: { type: "availability", status: "available" } });
    output(`\x1b]6973;prompt\x07$ ${verified ? "\x1b]6973;input\x07" : ""}\x1b[?2004h`);
    if (cwd) emit({ type: "cwd", path: cwd });
    emit({ type: "shellIntegration", event: { type: "promptStart", promptId: 1 } });
    await new Promise<void>((resolve) => terminal.write("", resolve));
  });
  const resizes = () => vi.mocked(invoke).mock.calls.flatMap(([command, args]) => command === "terminal_resize" ? [args] : []);
  return {
    container, bytes, emit, ghost, resizes, terminal, historyChanged: () => historyChanged?.(), key, prompt, receive, shellText,
    paste: (text: string) => act(() => terminal.paste(text)),
    close() {
      act(() => root.unmount());
      container.remove();
      vi.restoreAllMocks();
      vi.clearAllMocks();
      vi.unstubAllGlobals();
      setSetting(terminalSetting, original);
    },
  };
}

it.each([["ArrowRight", 39], ["End", 35]] as const)("accepts the displayed suffix with %s without submitting", async (accept, keyCode) => {
  const { bytes, ghost, key, prompt, receive, shellText, close } = await mount();
  try {
    await prompt();
    key("e", 69);
    key("c", 67);
    await receive("e");
    expect(ghost()).toBeUndefined();
    await receive("c");
    await vi.waitFor(() => expect(ghost()).toBe("ho saved command"));
    expect(shellText()).toBe("$ ec");
    expect(bytes()).toEqual([{ id: 42, data: "e" }, { id: 42, data: "c" }]);
    key(accept, keyCode);
    expect(bytes().at(-1)).toEqual({ id: 42, data: "\x1b[200~ho saved command\x1b[201~", generation: 0 });
    expect(ghost()).toBeUndefined();
    await receive("ho saved command");
    expect(shellText()).toBe("$ echo saved command");
    expect(listCommandHistory).toHaveBeenCalledTimes(1);
  } finally { close(); }
});

it("runs only what was typed when Enter is pressed with a suggestion showing", async () => {
  const { bytes, ghost, key, prompt, receive, close } = await mount();
  try {
    await prompt();
    key("e", 69);
    await receive("e");
    await vi.waitFor(() => expect(ghost()).toBe("cho saved command"));
    key("Enter", 13);
    expect(bytes()).toEqual([{ id: 42, data: "e" }, { id: 42, data: "\r" }]);
    expect(ghost()).toBeUndefined();
  } finally { close(); }
});

it("suggests at the end of an xterm-wrapped input line", async () => {
  const prefix = "echo " + "x".repeat(80);
  const { bytes, ghost, key, paste, prompt, receive, shellText, close } = await mount(Promise.resolve([`${prefix}-tail`]));
  try {
    await prompt();
    paste(prefix);
    await receive(prefix);
    expect(shellText()).toBe("xxxxxxx");
    await vi.waitFor(() => expect(ghost()).toBe("-tail"));
    key("ArrowLeft", 37);
    await receive("\x1b[D");
    expect(ghost()).toBeUndefined();
    key("End", 35);
    expect(bytes().at(-1)).toEqual({ id: 42, data: "\x1b[F" });
    await receive("\x1b[C");
    await vi.waitFor(() => expect(ghost()).toBe("-tail"));
    key("End", 35);
    expect(bytes().at(-1)).toEqual({ id: 42, data: "\x1b[200~-tail\x1b[201~", generation: 0 });
  } finally { close(); }
});

it("keeps shell Tab completion and hides the suggestion away from the line end, in the alternate buffer and when disabled", async () => {
  const { bytes, ghost, key, prompt, receive, close } = await mount();
  try {
    await prompt();
    key("e", 69);
    await receive("e");
    await vi.waitFor(() => expect(ghost()).toBe("cho saved command"));
    key("ArrowLeft", 37);
    await receive("\x1b[D");
    expect(ghost()).toBeUndefined();
    key("ArrowRight", 39);
    expect(bytes().at(-1)).toEqual({ id: 42, data: "\x1b[C" });
    await receive("\x1b[C");
    await vi.waitFor(() => expect(ghost()).toBe("cho saved command"));
    key("Tab", 9);
    expect(bytes().at(-1)).toEqual({ id: 42, data: "\t" });
    await receive("c");
    await vi.waitFor(() => expect(ghost()).toBe("ho saved command"));
    act(() => setSetting(terminalSetting, { ...getSetting(terminalSetting), commandHistory: false }));
    expect(ghost()).toBeUndefined();
    act(() => setSetting(terminalSetting, { ...getSetting(terminalSetting), commandHistory: true }));
    key("h", 72);
    await receive("h");
    await vi.waitFor(() => expect(ghost()).toBe("o saved command"));
    await receive("\x1b[?1049h");
    expect(ghost()).toBeUndefined();
    key("End", 35);
    expect(bytes().at(-1)).toEqual({ id: 42, data: "\x1b[F" });
  } finally { close(); }
});

it("requires a verified input boundary before suggesting history", async () => {
  const { bytes, ghost, key, prompt, receive, close } = await mount();
  try {
    await prompt(false);
    key("e", 69);
    await receive("e");
    expect(ghost()).toBeUndefined();
    key("End", 35);
    expect(bytes().at(-1)).toEqual({ id: 42, data: "\x1b[F" });
  } finally { close(); }
});

it("ignores a history reply from the previous Connection after reconnecting", async () => {
  let resolveHistory!: (commands: string[]) => void;
  const { bytes, emit, ghost, key, prompt, receive, close } = await mount(new Promise((resolve) => { resolveHistory = resolve; }));
  try {
    await prompt();
    key("e", 69);
    await receive("e");
    expect(ghost()).toBeUndefined();
    vi.mocked(listCommandHistory).mockResolvedValue(saved("echo fresh command"));
    await act(async () => {
      emit({ type: "connection", state: { state: "disconnected", reason: "test disconnect", reportReconnectFailure: false } });
      emit({ type: "connection", state: { state: "connected" } });
    });
    await receive("\r\n");
    await prompt();
    key("e", 69);
    await receive("e");
    await vi.waitFor(() => expect(ghost()).toBe("cho fresh command"));
    await act(async () => resolveHistory(["echo stale command"]));
    key("End", 35);
    expect(bytes().at(-1)).toEqual({ id: 42, data: "\x1b[200~cho fresh command\x1b[201~", generation: 1 });
  } finally { close(); }
});

it("withdraws a visible suggestion when Command history is cleared", async () => {
  const { ghost, key, prompt, receive, historyChanged, close } = await mount();
  try {
    await prompt();
    key("e", 69);
    await receive("e");
    await vi.waitFor(() => expect(ghost()).toBe("cho saved command"));
    vi.mocked(listCommandHistory).mockResolvedValue(saved());
    await act(async () => historyChanged());
    expect(ghost()).toBeUndefined();
    expect(listCommandHistory).toHaveBeenCalledTimes(2);
  } finally { close(); }
});

it("opens the opt-in list with Ctrl+Space, inserts a choice once and leaves Tab to the shell", async () => {
  const { bytes, container, key, prompt, receive, close } = await mount(undefined, true);
  try {
    await prompt();
    await receive("git ch");
    const open = async () => {
      await act(async () => {
        key(" ", 32, { code: "Space", ctrlKey: true });
        await import("./completion-catalog.json");
      });
      await vi.waitFor(() => expect(container.querySelector('[role="listbox"]')).not.toBeNull());
    };
    await open();
    key("Tab", 9);
    expect(bytes()).toEqual([{ id: 42, data: "\t" }]);
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    await receive("e");
    await open();
    expect(container.querySelector('[role="option"][aria-selected="true"]')?.textContent).toBe("checkout");
    key("Enter", 13);
    key("Enter", 13, { repeat: true });
    // The typed "che" is deleted and the whole word written.
    expect(bytes().at(-1)).toEqual({ id: 42, generation: 0, data: "\x7f\x7f\x7f\x1b[200~checkout \x1b[201~" });
    expect(bytes()).toHaveLength(2);
    expect(container.querySelector('[role="listbox"]')).toBeNull();
  } finally { close(); }
});

it("deletes the typed part of a completion with the Host's own Backspace byte", async () => {
  const { bytes, container, key, prompt, receive, close } = await mount(undefined, true, undefined, undefined, { backspace: "ctrlH" });
  try {
    await prompt();
    await receive("git che");
    await act(async () => {
      key(" ", 32, { code: "Space", ctrlKey: true });
      await import("./completion-catalog.json");
    });
    await vi.waitFor(() => expect(container.querySelector('[role="listbox"]')).not.toBeNull());
    key("Enter", 13);
    expect(bytes().at(-1)).toEqual({ id: 42, generation: 0, data: "\b\b\b\x1b[200~checkout \x1b[201~" });
  } finally { close(); }
});

it("explains an unavailable prompt without sending Ctrl+Space to the shell", async () => {
  const { bytes, container, key, prompt, close } = await mount(undefined, true);
  try {
    await prompt(false);
    key(" ", 32, { code: "Space", ctrlKey: true });
    expect(container.textContent).toContain("Completions are available at the end of an editable shell prompt.");
    expect(bytes()).toEqual([]);
    act(() => setSetting(terminalSetting, { ...getSetting(terminalSetting), shellIntegration: false }));
    key(" ", 32, { code: "Space", ctrlKey: true });
    expect(container.textContent).toContain("Turn on Shell integration in Terminal settings");
    expect(bytes()).toEqual([]);
    act(() => setSetting(terminalSetting, { ...getSetting(terminalSetting), completionList: false }));
    key(" ", 32, { code: "Space", ctrlKey: true });
    expect(container.textContent).not.toContain("Turn on Shell integration in Terminal settings");
    expect(bytes()).toEqual([{ id: 42, data: "\0" }]);
  } finally { close(); }
});

it("lists paths on the current Connection and discards a completion from a previous Connection", async () => {
  const { bytes, container, emit, key, prompt, receive, close } = await mount(undefined, true);
  try {
    let reply!: (value: unknown) => void;
    const response = new Promise((resolve) => { reply = resolve; });
    vi.mocked(invoke).mockImplementation((command, args) => {
      if (command !== "terminal_completion_paths") return Promise.resolve(undefined);
      (args as { onStart: { onmessage(value: null): void } }).onStart.onmessage(null);
      return response;
    });
    await prompt(true, "/work");
    act(() => emit({ type: "cwd", path: "/another-directory" }));
    await receive("cat docs/re");
    await act(async () => {
      key(" ", 32, { code: "Space", ctrlKey: true });
      await import("./completion-catalog.json");
    });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("terminal_completion_paths", {
      id: 42, generation: 0, query: { directory: "/work/docs/", prefix: "re", directoriesOnly: false },
      onStart: expect.anything(),
    }));
    act(() => {
      emit({ type: "connection", state: { state: "disconnected", reason: "test disconnect", reportReconnectFailure: false } });
      emit({ type: "connection", state: { state: "connected" } });
    });
    await act(async () => reply({ entries: [{ name: "report", kind: "file" }] }));
    expect(invoke).toHaveBeenCalledWith("terminal_completion_cancel", { id: 42, request: 12 });
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(bytes()).toEqual([]);

    vi.mocked(invoke).mockImplementation((command) => Promise.resolve(
      command === "terminal_completion_paths"
        ? { entries: [{ name: "report $HOME", kind: "file" }] }
        : undefined,
    ));
    await receive("\r\n");
    await prompt(true, "/fresh");
    await receive("cat re");
    await act(async () => {
      key(" ", 32, { code: "Space", ctrlKey: true });
      await import("./completion-catalog.json");
    });
    const candidate = container.querySelector<HTMLButtonElement>('[role="option"]');
    expect(candidate?.textContent).toBe("report $HOME");
    act(() => candidate?.click());
    expect(bytes()).toEqual([{ id: 42, generation: 1, data: "\x7f\x7f\x1b[200~'report $HOME' \x1b[201~" }]);
  } finally { close(); }
});

describe("the completion list", () => {
  const openList = async (key: (key: string, number: number, init?: KeyboardEventInit) => void, container: HTMLElement) => {
    await act(async () => {
      key(" ", 32, { code: "Space", ctrlKey: true });
      await import("./completion-catalog.json");
    });
    await vi.waitFor(() => expect(container.querySelector('[role="listbox"]')).not.toBeNull());
    return container.querySelector<HTMLElement>('[role="listbox"]')!;
  };

  it("replaces a fragment typed in another case and keeps reading the line afterwards", async () => {
    const { bytes, container, key, prompt, receive, shellText, close } = await mount(undefined, true);
    try {
      await prompt(true, "/work");
      await receive("git CH");
      await openList(key, container);
      expect(container.querySelector('[role="option"][aria-selected="true"]')?.textContent).toBe("checkout");
      key("Enter", 13);
      expect(bytes()).toEqual([{ id: 42, generation: 0, data: "\x7f\x7f\x1b[200~checkout \x1b[201~" }]);
      // The shell erases the fragment and echoes the pasted word.
      await receive("\b \b\b \bcheckout ");
      expect(shellText()).toBe("$ git checkout ");
      // The line is still read: the next list asks for the paths of the next word.
      await act(async () => {
        key(" ", 32, { code: "Space", ctrlKey: true });
        await import("./completion-catalog.json");
      });
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("terminal_completion_paths", expect.objectContaining({
        query: { directory: "/work/", prefix: "", directoriesOnly: false },
      })));
    } finally { close(); }
  });

  it("opens at the cursor's cell and above it near the bottom of the Terminal", async () => {
    const { container, key, prompt, receive, terminal, close } = await mount(undefined, true);
    const cell = { width: 8, height: 16 };
    const screen = { left: 12, top: 8, width: terminal.cols * cell.width, height: terminal.rows * cell.height };
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const rect = this.classList.contains("xterm-screen")
        ? screen
        : { left: 0, top: 0, width: screen.width + 16, height: screen.height + 16 };
      return { ...rect, x: rect.left, y: rect.top, right: rect.left + rect.width, bottom: rect.top + rect.height, toJSON() {} };
    });
    const listHeight = 5 * cell.height;
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.getAttribute("role") === "listbox" ? listHeight : 10;
    });
    try {
      await prompt();
      await receive("git ch");
      let list = await openList(key, container);
      // "$ git ch" leaves the cursor in column 8 of the first row; the list hangs under that cell.
      expect(list.style.left).toBe(`${screen.left + 8 * cell.width}px`);
      expect(list.style.top).toBe(`${screen.top + cell.height}px`);
      key("Escape", 27);

      await receive("\r\n".repeat(terminal.rows));
      await prompt();
      await receive("git ch");
      list = await openList(key, container);
      const cursorTop = screen.top + (terminal.rows - 1) * cell.height;
      expect(list.style.top).toBe(`${cursorTop - listHeight}px`);
      expect(list.style.left).toBe(`${screen.left + 8 * cell.width}px`);
    } finally { close(); }
  });

  it("hides the fix suggestion while it is open and closes when browse mode starts", async () => {
    const { container, emit, key, prompt, receive, close } = await mount(undefined, true);
    const fix = () => container.querySelector('[role="group"][aria-label="Suggested fix"]');
    try {
      await prompt();
      const line = "git push";
      await act(async () => {
        emit({ type: "output", data: new TextEncoder().encode(`${line}\r\n\x1b]6973;start;1;${line}\x07` +
          "fatal: The current branch main has no upstream branch.\r\n\r\n    git push --set-upstream origin main\r\n\x1b]6973;end;128\x07") });
        emit({ type: "shellIntegration", event: { type: "commandStart", commandLine: line, trusted: true } });
        emit({ type: "shellIntegration", event: { type: "commandEnd", exitCode: 128 } });
      });
      await prompt();
      await receive("");
      await vi.waitFor(() => expect(fix()).not.toBeNull());
      await openList(key, container);
      expect(fix()).toBeNull();
      key("Escape", 27);
      expect(container.querySelector('[role="listbox"]')).toBeNull();
      expect(fix()).not.toBeNull();

      await openList(key, container);
      key("M", 77, { code: "KeyM", ctrlKey: true, shiftKey: true });
      expect(container.querySelector('[role="listbox"]')).toBeNull();
    } finally { close(); }
  });
});

it("copies the last command's output and jumps to its prompt from the keyboard", async () => {
  const { container, emit, key, prompt, receive, close } = await mount();
  vi.mocked(writeClipboardText).mockResolvedValue(undefined);
  try {
    await prompt(true, "/srv");
    await act(async () => {
      emit({ type: "output", data: new TextEncoder().encode("make\r\n\x1b]6973;start;1;make\x07built\r\n\x1b]6973;end;0\x07") });
      emit({ type: "shellIntegration", event: { type: "commandStart", commandLine: "make", trusted: true } });
      emit({ type: "shellIntegration", event: { type: "commandEnd", exitCode: 0 } });
    });
    await prompt();
    await receive("");

    key("C", 67, { code: "KeyC", ctrlKey: true, altKey: true, shiftKey: true });
    expect(writeClipboardText).toHaveBeenCalledWith("built");

    key("ArrowUp", 38, { code: "ArrowUp", ctrlKey: true });
    key("ArrowUp", 38, { code: "ArrowUp", ctrlKey: true, shiftKey: true });
    expect(container.querySelector(".xterm")).not.toBeNull();
    expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "terminal_write")).toEqual([]);
  } finally { close(); }
});

it("shows a command's exit code and duration on its mark, and hides the marks when turned off", async () => {
  const { container, emit, prompt, receive, close } = await mount();
  const now = vi.spyOn(Date, "now");
  try {
    await prompt(true, "/srv");
    now.mockReturnValue(10_000);
    await act(async () => {
      emit({ type: "output", data: new TextEncoder().encode("make\r\n\x1b]6973;start;1;make\x07built\r\n") });
      emit({ type: "shellIntegration", event: { type: "commandStart", commandLine: "make", trusted: true } });
    });
    await receive("");
    now.mockReturnValue(11_500);
    await act(async () => {
      emit({ type: "output", data: new TextEncoder().encode("\x1b]6973;end;2\x07") });
      emit({ type: "shellIntegration", event: { type: "commandEnd", exitCode: 2 } });
    });
    await prompt();
    await receive("");

    const mark = await vi.waitFor(() => {
      const element = container.querySelector<HTMLElement>(".terminal-command-mark");
      expect(element?.dataset.state).toBe("failure");
      return element!;
    });
    act(() => { mark.dispatchEvent(new MouseEvent("mouseenter")); });
    const tooltip = container.querySelector("[role=tooltip]");
    expect(tooltip?.textContent).toContain("make");
    expect(tooltip?.textContent).toContain("Took 1.5 s");
    expect(tooltip?.textContent).toContain("Exit code 2");
    act(() => { mark.dispatchEvent(new MouseEvent("mouseleave")); });
    expect(container.querySelector("[role=tooltip]")).toBeNull();

    act(() => setSetting(terminalSetting, { ...getSetting(terminalSetting), commandDecorations: false }));
    await vi.waitFor(() => expect(container.querySelector(".terminal-command-mark")).toBeNull());
  } finally {
    now.mockRestore();
    close();
  }
});

describe("the Command mark menu", () => {
  type Mounted = Awaited<ReturnType<typeof mount>>;
  const run = async ({ emit, prompt, receive }: Mounted, line: string, output: string, code: number, trusted = true) => {
    await prompt(true, "/srv");
    await act(async () => {
      emit({ type: "output", data: new TextEncoder().encode(`${line}\r\n\x1b]6973;start;1;${line}\x07${output}\r\n\x1b]6973;end;${code}\x07`) });
      emit({ type: "shellIntegration", event: { type: "commandStart", commandLine: line, trusted } });
      emit({ type: "shellIntegration", event: { type: "commandEnd", exitCode: code } });
    });
    await prompt();
    await receive("");
  };
  const openMenu = async (container: HTMLElement, index = 0) => {
    const mark = await vi.waitFor(() => {
      const element = container.querySelectorAll<HTMLElement>(".terminal-command-mark")[index];
      expect(element).toBeDefined();
      return element!;
    });
    await act(async () => { mark.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  };
  const item = (items: HTMLElement[], label: string) => items.find((entry) => entry.textContent === label)!;
  const choose = async (container: HTMLElement, label: string, index = 0) => {
    const entry = item(await openMenu(container, index), label);
    await act(async () => {
      entry.click();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  };
  const writes = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "terminal_write").map(([, args]) => args);

  it("copies a command, its output, or both, and runs it again at an empty prompt", async () => {
    const mounted = await mount();
    const { container, close } = mounted;
    vi.mocked(writeClipboardText).mockResolvedValue(undefined);
    try {
      await run(mounted, "ls -a", "one\r\ntwo", 0);
      await run(mounted, "make", "built", 2);

      await choose(container, "Copy command", 0);
      expect(writeClipboardText).toHaveBeenLastCalledWith("ls -a");
      await choose(container, "Copy output", 0);
      expect(writeClipboardText).toHaveBeenLastCalledWith("one\ntwo");
      await choose(container, "Copy command and output", 0);
      expect(writeClipboardText).toHaveBeenLastCalledWith("ls -a\none\ntwo");
      await choose(container, "Copy output", 1);
      expect(writeClipboardText).toHaveBeenLastCalledWith("built");
      expect(writes()).toEqual([]);

      await choose(container, "Run again", 0);
      expect(writes()).toEqual([{ id: 42, data: "\x1b[200~ls -a\x1b[201~\r", generation: 0 }]);
      expect(document.querySelector('[role="menu"]')).toBeNull();
    } finally { close(); }
  });

  it("asks before running again a command line the shell's check value did not vouch for", async () => {
    const mounted = await mount();
    const { container, close } = mounted;
    const question = () => vi.waitFor(() => {
      const found = document.querySelector<HTMLElement>('[role="dialog"]');
      expect(found).not.toBeNull();
      return found!;
    });
    const button = (dialog: HTMLElement, label: string) => [...dialog.querySelectorAll("button")].find((entry) => entry.textContent === label)!;
    try {
      await run(mounted, "rm -rf ~", "", 0, false);

      await choose(container, "Run again", 0);
      expect(writes()).toEqual([]);
      let dialog = await question();
      expect(dialog.textContent).toContain("rm -rf ~");
      expect(document.activeElement).toBe(button(dialog, "Cancel"));
      await act(async () => button(dialog, "Cancel").click());
      expect(writes()).toEqual([]);

      await choose(container, "Run again", 0);
      dialog = await question();
      await act(async () => button(dialog, "Run").click());
      expect(writes()).toEqual([{ id: 42, data: "\x1b[200~rm -rf ~\x1b[201~\r", generation: 0 }]);
    } finally { close(); }
  });

  it("offers Run again only while the Terminal shows an empty prompt", async () => {
    const mounted = await mount();
    const { container, emit, key, receive, close } = mounted;
    try {
      await run(mounted, "make", "built", 0);
      key("x", 88);
      await receive("x");
      let items = await openMenu(container);
      expect(item(items, "Run again").getAttribute("aria-disabled")).toBe("true");
      expect(item(items, "Copy command").getAttribute("aria-disabled")).toBeNull();
      await act(async () => item(items, "Run again").click());
      expect(writes()).toEqual([{ id: 42, data: "x" }]);
      await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });

      await receive("\r\n");
      await act(async () => {
        emit({ type: "output", data: new TextEncoder().encode("\x1b]6973;start;1;sleep 9\x07") });
        emit({ type: "shellIntegration", event: { type: "commandStart", commandLine: "sleep 9", trusted: true } });
      });
      await receive("");
      items = await openMenu(container, 1);
      expect(item(items, "Run again").getAttribute("aria-disabled")).toBe("true");
      expect(item(items, "Fold output").getAttribute("aria-disabled")).toBe("true");
    } finally { close(); }
  });

  it("folds a command's output behind a labelled row, which unfolds it on a click", async () => {
    const mounted = await mount();
    const { container, close } = mounted;
    vi.mocked(writeClipboardText).mockResolvedValue(undefined);
    const placeholder = () => container.querySelector<HTMLElement>(".terminal-command-fold");
    try {
      await run(mounted, "ls -a", "one\r\ntwo", 0);
      await run(mounted, "true", "", 0);
      expect(item(await openMenu(container, 1), "Fold output").getAttribute("aria-disabled")).toBe("true");
      await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });

      await choose(container, "Fold output", 0);
      await vi.waitFor(() => expect(placeholder()?.textContent).toBe("2 rows folded"));
      expect(placeholder()?.title).toBe("Click to unfold");
      await choose(container, "Copy output", 0);
      expect(writeClipboardText).toHaveBeenLastCalledWith("one\ntwo");

      await choose(container, "Unfold output", 0);
      await vi.waitFor(() => expect(placeholder()).toBeNull());
      await choose(container, "Fold output", 0);
      await vi.waitFor(() => expect(placeholder()).not.toBeNull());
      await act(async () => { placeholder()!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
      await vi.waitFor(() => expect(placeholder()).toBeNull());
    } finally { close(); }
  });
});

describe("the Command outline", () => {
  type Mounted = Awaited<ReturnType<typeof mount>>;
  const run = async ({ emit, prompt, receive }: Mounted, line: string, output: string, code: number) => {
    await prompt(true, "/srv");
    await act(async () => {
      emit({ type: "output", data: new TextEncoder().encode(`${line}\r\n\x1b]6973;start;1;${line}\x07${output}\r\n\x1b]6973;end;${code}\x07`) });
      emit({ type: "shellIntegration", event: { type: "commandStart", commandLine: line, trusted: true } });
      emit({ type: "shellIntegration", event: { type: "commandEnd", exitCode: code } });
    });
    await prompt();
    await receive("");
  };
  const outline = () => document.querySelector<HTMLElement>('[aria-label="Command outline"]')!;
  const rows = () => [...outline().querySelectorAll<HTMLButtonElement>("li > button:first-child")];
  const listed = () => rows().map((row) => row.textContent);
  const filter = (text: string) => act(async () => {
    const input = outline().querySelector<HTMLInputElement>('input[type="search"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const openActions = async (index: number) => {
    const more = outline().querySelectorAll<HTMLButtonElement>('li button[aria-label="Command actions"]')[index]!;
    await act(async () => more.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  };
  const writes = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "terminal_write").map(([, args]) => args);

  it("lists the Terminal's commands as they run, newest first, and filters them by command line", async () => {
    const mounted = await mount(undefined, false, <CommandOutline paneId="pane" />);
    try {
      expect(outline().textContent).toContain("No commands yet");
      await run(mounted, "ls -a", "one\r\ntwo", 0);
      await vi.waitFor(() => expect(listed()).toEqual(["ls -a"]));
      await run(mounted, "make test", "failed", 2);
      await vi.waitFor(() => expect(listed()).toEqual(["make test2", "ls -a"]));

      await filter("LS");
      expect(listed()).toEqual(["ls -a"]);
      await filter("nothing like it");
      expect(listed()).toEqual([]);
      expect(outline().textContent).toContain("No matching commands");
    } finally { mounted.close(); }
  });

  it("jumps to a command and highlights it for a moment", async () => {
    const mounted = await mount(undefined, false, <CommandOutline paneId="pane" />);
    try {
      await run(mounted, "ls -a", "one", 0);
      await vi.waitFor(() => expect(rows()).toHaveLength(1));
      await act(async () => rows()[0]!.click());
      await vi.waitFor(() => expect(mounted.container.querySelector(".terminal-command-highlight")).not.toBeNull());
    } finally { mounted.close(); }
  });

  it("previews the start of a command's output", async () => {
    const mounted = await mount(undefined, false, <CommandOutline paneId="pane" />);
    try {
      const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
      await run(mounted, "seq", lines.join("\r\n"), 0);
      await vi.waitFor(() => expect(rows()).toHaveLength(1));
      await act(async () => rows()[0]!.focus());
      const preview = await vi.waitFor(() => {
        const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]');
        expect(tooltip).not.toBeNull();
        return tooltip!;
      });
      expect(preview.textContent).toContain("line 1\nline 2");
      expect(preview.textContent).toContain("line 8");
      expect(preview.textContent).not.toContain("line 9");
    } finally { mounted.close(); }
  });

  it("copies a command's output and runs it again from its row's menu, by keyboard", async () => {
    const mounted = await mount(undefined, false, <CommandOutline paneId="pane" />);
    vi.mocked(writeClipboardText).mockResolvedValue(undefined);
    try {
      await run(mounted, "ls -a", "one\r\ntwo", 0);
      await vi.waitFor(() => expect(rows()).toHaveLength(1));

      let items = await openActions(0);
      expect(items.map((item) => item.textContent)).toEqual(["Copy command", "Copy output", "Copy command and output", "Fold output", "Run again"]);
      await act(async () => {
        items[1]!.click();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
      expect(writeClipboardText).toHaveBeenLastCalledWith("one\ntwo");

      items = await openActions(0);
      await act(async () => items[4]!.click());
      expect(writes()).toEqual([{ id: 42, data: "\x1b[200~ls -a\x1b[201~\r", generation: 0 }]);
    } finally { mounted.close(); }
  });
});

describe("fix suggestions", () => {
  type Mounted = Awaited<ReturnType<typeof mount>>;
  const run = async ({ emit, prompt, receive }: Mounted, line: string, output: string, code: number) => {
    await prompt();
    await act(async () => {
      emit({ type: "output", data: new TextEncoder().encode(`${line}\r\n\x1b]6973;start;1;${line}\x07${output}\r\n\x1b]6973;end;${code}\x07`) });
      emit({ type: "shellIntegration", event: { type: "commandStart", commandLine: line, trusted: true } });
      emit({ type: "shellIntegration", event: { type: "commandEnd", exitCode: code } });
    });
    await prompt();
    await receive("");
  };
  const noUpstream = "fatal: The current branch main has no upstream branch.\r\n\r\n    git push --set-upstream origin main\r\n";
  const entry = () => document.querySelector<HTMLElement>('[role="group"][aria-label="Suggested fix"]');
  const button = (label: string) => [...entry()!.querySelectorAll<HTMLButtonElement>("button")]
    .find((candidate) => candidate.textContent === label || candidate.getAttribute("aria-label") === label)!;
  const writes = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "terminal_write").map(([, args]) => args);

  it("offers a fix once a matching command fails and puts it in the command line without running it", async () => {
    const mounted = await mount();
    const { receive, shellText, close } = mounted;
    try {
      await run(mounted, "git status", "nothing to commit", 0);
      expect(entry()).toBeNull();
      await run(mounted, "git push", noUpstream, 128);
      await vi.waitFor(() => expect(entry()?.textContent).toContain("git push --set-upstream origin main"));
      expect(entry()?.textContent).toContain("Push and set the upstream branch");

      await act(async () => button("Use").click());
      expect(writes()).toEqual([{ id: 42, data: "\x1b[200~git push --set-upstream origin main\x1b[201~", generation: 0 }]);
      expect(entry()).toBeNull();
      await receive("git push --set-upstream origin main");
      expect(shellText()).toBe("$ git push --set-upstream origin main");
    } finally { close(); }
  });

  it("hides the fix while the prompt has input, once dismissed, and when turned off in Settings", async () => {
    const mounted = await mount();
    const { key, receive, close } = mounted;
    try {
      await run(mounted, "git push", noUpstream, 128);
      await vi.waitFor(() => expect(entry()).not.toBeNull());
      key("x", 88);
      await receive("x");
      await vi.waitFor(() => expect(entry()).toBeNull());
      await run(mounted, "git push", noUpstream, 128);
      await vi.waitFor(() => expect(entry()).not.toBeNull());
      await act(async () => button("Dismiss").click());
      expect(entry()).toBeNull();
      await run(mounted, "git status", "nothing to commit", 0);
      expect(entry()).toBeNull();

      await run(mounted, "gti log", "bash: gti: command not found", 127);
      await vi.waitFor(() => expect(entry()?.textContent).toContain("git log"));
      act(() => setSetting(terminalSetting, { ...getSetting(terminalSetting), commandFixes: false }));
      expect(entry()).toBeNull();
      await run(mounted, "gti log", "bash: gti: command not found", 127);
      expect(entry()).toBeNull();
      act(() => setSetting(terminalSetting, { ...getSetting(terminalSetting), commandFixes: true }));
      await vi.waitFor(() => expect(entry()?.textContent).toContain("git log"));
      expect(writes()).toEqual([{ id: 42, data: "x" }]);
    } finally { close(); }
  });

  it("opens a merge request link a push printed", async () => {
    const mounted = await mount();
    vi.mocked(openExternalUrl).mockResolvedValue(undefined);
    try {
      await run(mounted, "git push -u origin login",
        "remote: Create a pull request for 'login' on GitHub by visiting:\r\nremote:      https://github.com/acme/app/pull/new/login\r\n", 0);
      await vi.waitFor(() => expect(entry()?.textContent).toContain("https://github.com/acme/app/pull/new/login"));
      await act(async () => button("Open link").click());
      expect(openExternalUrl).toHaveBeenCalledWith("https://github.com/acme/app/pull/new/login");
      expect(entry()).toBeNull();
      expect(writes()).toEqual([]);
    } finally { mounted.close(); }
  });
});

it("pings an address in the output by typing the command at the empty prompt", async () => {
  const { bytes, container, key, prompt, receive, close } = await mount();
  const surface = container.querySelector<HTMLElement>(".xterm-screen")!;
  surface.style.padding = "0px";
  const mouse = (type: string, init: MouseEventInit = {}) =>
    surface.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 4, clientY: 2, ...init }));
  const pingItem = async () => {
    act(() => { mouse("mousemove"); });
    await act(async () => {
      mouse("mousedown", { button: 2 });
      mouse("mouseup", { button: 2 });
      mouse("contextmenu", { button: 2 });
    });
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((entry) => entry.textContent === "Ping 192.0.2.10")!;
  };
  try {
    await receive("192.0.2.10 is up\r\n");
    await prompt();
    key("x", 88);
    await receive("x");
    let ping = await pingItem();
    expect(ping.getAttribute("aria-disabled")).toBe("true");
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });

    await receive("\r\n");
    await prompt();
    const typed = bytes().length;
    ping = await pingItem();
    expect(ping.getAttribute("aria-disabled")).toBeNull();
    await act(async () => ping.click());
    expect(bytes().slice(typed)).toEqual([{ id: 42, data: "\x1b[200~ping 192.0.2.10\x1b[201~\r", generation: 0 }]);
  } finally { close(); }
});

describe("resizing", () => {
  it("sends a burst of size changes to the backend merged, always ending with the last", async () => {
    const { resizes, terminal, close } = await mount();
    try {
      await vi.waitFor(() => expect(resizes()).toEqual([{ id: 42, size: { cols: terminal.cols, rows: terminal.rows } }]));
      act(() => {
        for (let rows = 25; rows <= 40; rows++) terminal.resize(terminal.cols, rows);
      });
      await vi.waitFor(() => expect(resizes().at(-1)).toEqual({ id: 42, size: { cols: terminal.cols, rows: 40 } }));
      expect(resizes().length).toBeLessThanOrEqual(3);
      await new Promise((resolve) => setTimeout(resolve, RESIZE_SEND_MS * 2));
      expect(resizes().at(-1)).toEqual({ id: 42, size: { cols: terminal.cols, rows: 40 } });
    } finally { close(); }
  });

  it("gives the remote the size the screen reached while it was connecting", async () => {
    let connected!: (id: number) => void;
    let openedWith: TerminalSize | undefined;
    const { resizes, terminal, close } = await mount(undefined, false, undefined, (size) => {
      openedWith = size;
      return new Promise<number>((resolve) => { connected = resolve; });
    });
    try {
      expect(openedWith).toEqual({ cols: 80, rows: 24 });
      act(() => terminal.resize(100, 30));
      act(() => terminal.resize(120, 40));
      expect(resizes()).toEqual([]);
      await act(async () => connected(42));
      await vi.waitFor(() => expect(resizes()).toEqual([{ id: 42, size: { cols: 120, rows: 40 } }]));
    } finally { close(); }
  });
});

describe("after a reconnect", () => {
  const reconnect = (emit: (event: TerminalEvent) => void) => act(async () => {
    emit({ type: "connection", state: { state: "disconnected", reason: "test disconnect", reportReconnectFailure: false } });
    emit({ type: "connection", state: { state: "connected" } });
  });
  /** Asks the screen itself whether a DEC private mode is set (DECRQM). */
  const modeSet = (terminal: Terminal, mode: number) => act(async () => new Promise<boolean>((resolve) => {
    const reply = terminal.onData((data) => {
      reply.dispose();
      resolve(data === `\x1b[?${mode};1$y`);
    });
    terminal.write(`\x1b[?${mode}$p`);
  }));

  it("turns off the modes the lost shell left on before the new shell's output", async () => {
    const { bytes, container, emit, key, paste, receive, terminal, close } = await mount();
    const surface = container.querySelector<HTMLElement>(".xterm-screen")!;
    surface.style.padding = "0px";
    const click = () => act(() => {
      for (const type of ["mousedown", "mouseup"]) {
        surface.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 4, clientY: 2 }));
      }
    });
    const sent = () => bytes().map((args) => (args as { data: string }).data);
    try {
      await receive("$ vim notes\r\n");
      await receive("\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[?2004h\x1b[?1h\x1b[?25l\x1b[5;1Hediting");
      click();
      expect(sent().some((data) => data.startsWith("\x1b[<0;"))).toBe(true);
      const before = sent().length;

      await reconnect(emit);
      await receive("$ ");

      expect(terminal.buffer.active.type).toBe("normal");
      expect(terminal.modes.mouseTrackingMode).toBe("none");
      expect(terminal.modes.bracketedPasteMode).toBe(false);
      expect(terminal.modes.applicationCursorKeysMode).toBe(false);
      expect(await modeSet(terminal, 25)).toBe(true);
      const line = (row: number) => terminal.buffer.active.getLine(row)?.translateToString(true);
      expect([line(0), line(1)]).toEqual(["$ vim notes", "$ "]);

      click();
      paste("echo pasted");
      key("ArrowUp", 38);
      // The only other input is the screen's answer to the cursor query.
      expect(sent().slice(before)).toEqual(["\x1b[?25;1$y", "echo pasted", "\x1b[A"]);
    } finally { close(); }
  });

  it("leaves a screen that never left the normal buffer where it was", async () => {
    const { emit, receive, terminal, close } = await mount();
    try {
      await receive("first\r\nsecond\r\n$ ");
      await reconnect(emit);
      await receive("again$ ");
      const line = (row: number) => terminal.buffer.active.getLine(row)?.translateToString(true);
      expect([line(0), line(1), line(2)]).toEqual(["first", "second", "$ again$ "]);
    } finally { close(); }
  });
});

describe("browse mode", () => {
  type Mounted = Awaited<ReturnType<typeof mount>>;
  const run = async ({ emit, prompt, receive }: Mounted, line: string, output: string, code: number) => {
    await prompt();
    await act(async () => {
      emit({ type: "output", data: new TextEncoder().encode(`${line}\r\n\x1b]6973;start;1;${line}\x07${output}\r\n\x1b]6973;end;${code}\x07`) });
      emit({ type: "shellIntegration", event: { type: "commandStart", commandLine: line, trusted: true } });
      emit({ type: "shellIntegration", event: { type: "commandEnd", exitCode: code } });
    });
    await prompt();
    await receive("");
  };
  const browse = ({ key }: Mounted) => key("M", 77, { code: "KeyM", ctrlKey: true, shiftKey: true });
  const writes = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "terminal_write").map(([, args]) => args);
  const menuItem = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((entry) => entry.textContent === label)!;
  const fix = () => document.querySelector<HTMLElement>('[role="group"][aria-label="Suggested fix"]');

  it("types nothing from Run again, a fix's Use or Ping, until it ends", async () => {
    const mounted = await mount();
    const { container, key, receive, close } = mounted;
    try {
      await receive("192.0.2.10 is up\r\n");
      await run(mounted, "git push", "fatal: The current branch main has no upstream branch.\r\n\r\n    git push --set-upstream origin main\r\n", 128);
      await vi.waitFor(() => expect(fix()).not.toBeNull());
      browse(mounted);
      key("j", 74, { code: "KeyJ" });

      await act(async () => [...fix()!.querySelectorAll("button")].find((button) => button.textContent === "Use")!.click());
      expect(fix()).not.toBeNull();

      const mark = await vi.waitFor(() => {
        const element = container.querySelector<HTMLElement>(".terminal-command-mark");
        expect(element).not.toBeNull();
        return element!;
      });
      await act(async () => { mark.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
      await act(async () => {
        menuItem("Run again").click();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
      await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });

      const surface = container.querySelector<HTMLElement>(".xterm-screen")!;
      surface.style.padding = "0px";
      const mouse = (type: string, init: MouseEventInit = {}) =>
        surface.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 4, clientY: 2, ...init }));
      act(() => { mouse("mousemove"); });
      await act(async () => {
        mouse("mousedown", { button: 2 });
        mouse("mouseup", { button: 2 });
        mouse("contextmenu", { button: 2 });
      });
      expect(menuItem("Ping 192.0.2.10").getAttribute("aria-disabled")).toBe("true");
      expect(menuItem("Paste").getAttribute("aria-disabled")).toBe("true");
      await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      expect(writes()).toEqual([]);

      key("Escape", 27, { code: "Escape" });
      await act(async () => [...fix()!.querySelectorAll("button")].find((button) => button.textContent === "Use")!.click());
      expect(writes()).toEqual([{ id: 42, data: "\x1b[200~git push --set-upstream origin main\x1b[201~", generation: 0 }]);
    } finally { close(); }
  });
});
