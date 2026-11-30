import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { save } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { invoke } from "@tauri-apps/api/core";
import { BroadcastPaneContext, createBroadcast } from "@/features/workspace/broadcast";
import { restoreTerminalScreen } from "@/features/workspace/tab-window-move";
import { currentPlatform } from "@/features/workspace/shortcuts";
import { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { shortcutSetting } from "@/features/workspace/shortcut-settings";
import i18n, { startI18n } from "@/i18n";
import { toastStore } from "@/features/toasts/toastStore";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import { getSetting, setSetting } from "@/lib/storage";
import { ThemeContext } from "@/theme/theme-context";
import { appearanceSetting } from "@/theme/theme";
import { appThemes } from "@/theme/themes";
import { terminalSearchDecorations, manualHighlightColors } from "@/theme/terminal-themes";
import { attachCommandDecorations } from "./command-decorations";
import { attachCommandMarks } from "./command-marks";
import { commandOutlines } from "./command-outline";
import { TerminalPaneMenuContext } from "./terminal-pane-menu";
import type { QuickConnectTarget } from "@/lib/ipc/hosts";
import { SIZE_OVERLAY_MS, XtermView } from "./XtermView";
import { defaultTerminalPrefs, terminalSetting, type TerminalPrefs } from "./terminal-prefs";
import { maxClipboardWriteBytes } from "./xterm-clipboard";
import { timedSendSetting, timedSends } from "./timed-send-runs";
import { layoutSetting } from "@/features/shell/shell-layout";
import type { Snippet } from "@/lib/ipc/snippets";
import { browseModes } from "./browse-mode";
import type { OutputTimes } from "./output-times";

vi.hoisted(() => {
  // xterm checks for a canvas while its module loads.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ readText: vi.fn(), writeText: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("@tauri-apps/api/core", { spy: true });

vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    onContextLoss() {}
    activate() { throw new Error("WebGL unavailable in jsdom"); }
    dispose() {}
  },
}));

beforeAll(startI18n);

/** The callbacks of every ResizeObserver the mounted views created. */
const resizeObservers: (() => void)[] = [];

/** The colours the scrollbar's overview ruler painted on its last draw. */
const ruler: string[] = [];

interface MountOptions {
  atEmptyPrompt?: boolean;
  runAtPrompt?(commandLine: string): boolean;
  quickConnect?(target: QuickConnectTarget): void;
  onTerminalKey?(event: KeyboardEvent): boolean;
  /** The backend reports when output arrived (the time column). */
  outputTimes?: boolean;
}

function mountTerminal(
  broadcast?: ReturnType<typeof createBroadcast>,
  pasteImage?: () => Promise<void>,
  historyHostId?: string,
  options: MountOptions = {},
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resizeObservers.push(callback); }
    observe() {} unobserve() {} disconnect() {}
  });
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal("matchMedia", () => ({ addListener() {}, removeListener() {} }));
  // jsdom has no canvas; give the scrollbar's overview ruler a context that records what it fills.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    if (!this.classList.contains("xterm-decoration-overview-ruler")) return null;
    const context = {
      fillStyle: "",
      lineWidth: 1,
      clearRect: () => { ruler.length = 0; },
      fillRect: () => { ruler.push(context.fillStyle); },
    };
    return context as unknown as CanvasRenderingContext2D;
  } as never);
  // jsdom has no layout. Give xterm an 8×10 character measurement so it can hit-test real buffer cells.
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(32 * 8);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(10);

  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  let terminal!: Terminal;
  let times!: OutputTimes;
  const input: string[] = [];
  const imagePasteRef = { current: pasteImage ?? null };
  const render = ({ atEmptyPrompt, runAtPrompt, quickConnect, onTerminalKey, outputTimes }: MountOptions) => act(() => root.render(
    <ThemeContext.Provider value={{
      theme: appThemes.light,
      settings: appearanceSetting.defaults,
      setTheme() {},
      setLightTheme() {},
      setDarkTheme() {},
      setZoom() {},
      setFontFamily() {},
      preview() {},
    }}>
      <BroadcastPaneContext.Provider value={broadcast && { broadcast, tabId: "work", paneId: "source" }}>
        <TerminalPaneMenuContext.Provider value={quickConnect && { quickConnect }}>
          <TooltipProvider>
            <XtermView active imagePasteRef={imagePasteRef} historyHostId={historyHostId} canPasteHistory={() => true}
              atEmptyPrompt={atEmptyPrompt} runAtPrompt={runAtPrompt} onTerminalKey={onTerminalKey} outputTimes={outputTimes}
              attach={(xterm, _links, _browse, _paste, outputTimesOf) => {
                terminal = xterm;
                times = outputTimesOf!;
                const subscription = xterm.onData((data) => input.push(data));
                return () => subscription.dispose();
              }} />
          </TooltipProvider>
        </TerminalPaneMenuContext.Provider>
      </BroadcastPaneContext.Provider>
    </ThemeContext.Provider>,
  ));
  render(options);
  return {
    container,
    terminal,
    times,
    input,
    rerender: (next: MountOptions) => render({ ...options, ...next }),
    cleanup() {
      act(() => root.unmount());
      container.remove();
      resizeObservers.length = 0;
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    },
  };
}

function openContextMenu(terminal: Terminal) {
  return act(async () => terminal.element!.dispatchEvent(new MouseEvent("contextmenu", {
    bubbles: true, cancelable: true, button: 2, clientX: 12, clientY: 12,
  })));
}

function menuItem(label: string) {
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === label);
}

async function chooseMenuItem(label: string) {
  const item = menuItem(label);
  expect(item).toBeDefined();
  await act(async () => item!.click());
}

it("selects all Terminal output and copies the xterm selection from the right-click menu", async () => {
  const original = getSetting(terminalSetting);
  setSetting(terminalSetting, { ...original, copyOnSelect: false });
  const { terminal, cleanup } = mountTerminal();
  vi.mocked(writeText).mockResolvedValue(undefined);
  try {
    await act(async () => new Promise<void>((resolve) => terminal.write("Build passed", resolve)));
    await openContextMenu(terminal);
    expect(menuItem("Copy")?.getAttribute("aria-disabled")).toBe("true");
    await chooseMenuItem("Select All");
    expect(terminal.getSelection().trim()).toBe("Build passed");

    act(() => terminal.select(6, 0, 6));
    await openContextMenu(terminal);
    await chooseMenuItem("Copy");
    expect(writeText).toHaveBeenCalledExactlyOnceWith("passed");
    await vi.waitFor(() => expect(document.activeElement).toBe(terminal.textarea));
  } finally {
    cleanup();
    vi.mocked(writeText).mockClear();
    setSetting(terminalSetting, original);
  }
});

it("saves the whole Terminal as text from the right-click menu, with wrapped lines joined", async () => {
  const { terminal, cleanup } = mountTerminal();
  vi.mocked(save).mockResolvedValue("/tmp/terminal.txt");
  const ipc = vi.mocked(invoke).mockResolvedValue(undefined);
  try {
    const long = "x".repeat(terminal.cols + 5);
    await act(async () => new Promise<void>((resolve) => terminal.write(`$ make   \r\n${long}\r\ndone`, resolve)));
    await openContextMenu(terminal);
    await chooseMenuItem("Save content as text…");

    await vi.waitFor(() => expect(ipc).toHaveBeenCalledWith("text_file_save", { path: "/tmp/terminal.txt", text: `$ make\n${long}\ndone\n` }));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ title: "Save Terminal content", defaultPath: expect.stringMatching(/^terminal-.*\.txt$/) }));
    await vi.waitFor(() => expect(toastStore.getState().visible.map((toast) => toast.message(i18n.t))).toContain("Saved to /tmp/terminal.txt"));
  } finally {
    cleanup();
    vi.mocked(invoke).mockReset();
    vi.mocked(save).mockReset();
  }
});

it("highlights every copy of the selection from the right-click menu in the theme's colour and clears them", async () => {
  const { terminal, cleanup } = mountTerminal();
  const decorate = vi.spyOn(terminal, "registerDecoration");
  const highlights = () => decorate.mock.calls.flatMap(([options], index) =>
    decorate.mock.results[index]?.value && !options.marker.isDisposed && options.backgroundColor
      ? [{ row: options.marker.line, x: options.x, background: options.backgroundColor }]
      : []);
  const yellow = manualHighlightColors(appThemes.light.terminal).yellow.background;
  try {
    await act(async () => new Promise<void>((resolve) => terminal.write("timeout a\r\nb timeout", resolve)));
    await openContextMenu(terminal);
    expect(menuItem("Highlight selection")?.getAttribute("aria-disabled")).toBe("true");
    expect(menuItem("Clear highlights")?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

    act(() => terminal.select(0, 0, 7));
    await openContextMenu(terminal);
    await chooseMenuItem("Highlight selection");
    await vi.waitFor(() => expect(highlights()).toEqual([{ row: 0, x: 0, background: yellow }, { row: 1, x: 2, background: yellow }]));

    await openContextMenu(terminal);
    await chooseMenuItem("Clear highlights");
    expect(highlights()).toEqual([]);
  } finally {
    cleanup();
  }
});

it("confirms menu paste before sending it to the Terminal and its Broadcast peers, each in its own bracketed-paste mode", async () => {
  const { terminal, input, inTab, otherTab, cleanup } = broadcastFixture();
  vi.mocked(readText).mockResolvedValue("one\ntwo");
  try {
    await act(async () => new Promise<void>((resolve) => terminal.write("\x1b[?2004h", resolve)));
    await openContextMenu(terminal);
    await chooseMenuItem("Paste");
    expect(pasteDialog()?.querySelector("h2")?.textContent).toBe("Paste 2 lines?");
    expect(input).toEqual([]);
    expect(inTab).not.toHaveBeenCalled();
    await answerPaste("Paste");
    expect(input).toEqual(["\x1b[200~one\rtwo\x1b[201~"]);
    expect(inTab).toHaveBeenCalledExactlyOnceWith("one\rtwo");
    expect(otherTab).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(document.activeElement).toBe(terminal.textarea));
  } finally {
    cleanup();
    vi.mocked(readText).mockReset();
  }
});

it("right-clicks straight into the same paste path when direct paste is selected", async () => {
  const original = getSetting(terminalSetting);
  setSetting(terminalSetting, { ...original, rightClick: "paste" });
  const { terminal, input, cleanup } = mountTerminal();
  vi.mocked(readText).mockResolvedValue("one\ntwo");
  try {
    await openContextMenu(terminal);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(pasteDialog()?.querySelector("h2")?.textContent).toBe("Paste 2 lines?");
    expect(input).toEqual([]);
    await answerPaste("Paste");
    expect(input).toEqual(["one\rtwo"]);
  } finally {
    cleanup();
    vi.mocked(readText).mockReset();
    setSetting(terminalSetting, original);
  }
});

it("fuzzy searches the focused Host and pastes the chosen command without Enter or Broadcast", async () => {
  const { terminal, input, inTab, otherTab, cleanup } = broadcastFixture("saved-host");
  vi.mocked(invoke).mockResolvedValue(historyEntries("git status", "cargo test"));
  try {
    await openHistory(terminal);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("command_history_list", { hostId: "saved-host" });
    const search = document.querySelector<HTMLInputElement>('[role="combobox"]')!;
    expect(search).toBe(document.activeElement);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "cgt");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect([...document.querySelectorAll('[role="option"]')].map((item) => item.textContent)).toEqual(["cargo test"]);
    await act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    expect(input).toEqual(["cargo test"]);
    expect(inTab).not.toHaveBeenCalled();
    expect(otherTab).not.toHaveBeenCalled();
  } finally {
    cleanup();
    vi.mocked(invoke).mockReset();
  }
});

it("keeps line breaks in a bracketed paste and rejects unbracketed or escaped commands", async () => {
  const { terminal, input, inTab, cleanup } = broadcastFixture("saved-host");
  vi.mocked(invoke).mockResolvedValue(historyEntries("echo one\necho two\n", "echo three\x1b[201~\necho four"));
  try {
    await openHistory(terminal);
    const search = document.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const key = (key: string) => act(async () => search.dispatchEvent(new KeyboardEvent("keydown", {
      key, bubbles: true, cancelable: true,
    })));
    await key("Enter");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("require bracketed paste");
    expect(input).toEqual([]);
    await act(async () => new Promise<void>((resolve) => terminal.write("\x1b[?2004h", resolve)));
    await key("ArrowDown");
    await key("Enter");
    expect(input).toEqual([]);
    await key("ArrowUp");
    await key("Enter");
    expect(input).toEqual(["\x1b[200~echo one\recho two\r\x1b[201~"]);
    expect(inTab).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(document.activeElement).toBe(terminal.textarea));
  } finally {
    cleanup();
    vi.mocked(invoke).mockReset();
  }
});

it("clears the focused Host's history after confirmation", async () => {
  const { terminal, cleanup } = mountTerminal(undefined, undefined, "saved-host");
  vi.mocked(invoke).mockResolvedValueOnce(historyEntries("git status")).mockResolvedValueOnce(undefined);
  try {
    await openHistory(terminal);
    const button = (label: string) => [...document.querySelectorAll("button")].find((item) => item.textContent === label)!;
    await act(async () => button("Clear this Host’s history").click());
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => button("Clear history").click());
    expect(invoke).toHaveBeenLastCalledWith("command_history_clear", { hostId: "saved-host" });
    expect(document.querySelector('[role="option"]')).toBeNull();
    expect(document.querySelector('[role="status"]')?.textContent).toBe("This Host has no recorded commands.");
  } finally {
    cleanup();
    vi.mocked(invoke).mockReset();
  }
});

it("ranks the focused Host's commands and removes one with its button or Shift+Delete", async () => {
  const { terminal, cleanup } = mountTerminal(undefined, undefined, "saved-host");
  const now = Date.now();
  let saved = [
    { command: "git status", count: 1, lastUsed: now },
    { command: "sudo git pull", count: 30, lastUsed: now - 60_000 },
    { command: "git log", count: 9, lastUsed: now - 120_000 },
  ];
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "command_history_list") return saved;
    if (command === "command_history_remove") {
      saved = saved.filter((entry) => entry.command !== (args as { command: string }).command);
    }
  });
  const options = () => [...document.querySelectorAll('[role="option"]')].map((item) => item.textContent);
  try {
    await openHistory(terminal);
    const search = document.querySelector<HTMLInputElement>('[role="combobox"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "git");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Commands starting with the search come first, the more used of them before the newer.
    expect(options()).toEqual(["git log", "git status", "sudo git pull"]);

    const remove = document.querySelectorAll<HTMLButtonElement>('[role="option"] button[aria-label="Remove from history"]')[1]!;
    await act(async () => remove.click());
    expect(invoke).toHaveBeenLastCalledWith("command_history_remove", { hostId: "saved-host", command: "git status" });
    expect(options()).toEqual(["git log", "sudo git pull"]);

    await act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", shiftKey: true, bubbles: true, cancelable: true })));
    expect(invoke).toHaveBeenLastCalledWith("command_history_remove", { hostId: "saved-host", command: "git log" });
    expect(options()).toEqual(["sudo git pull"]);
    expect(search).toBe(document.activeElement);
  } finally {
    cleanup();
    vi.mocked(invoke).mockReset();
  }
});

it("shows stand-in addresses in the history list in privacy mode and pastes the real command", async () => {
  const { terminal, input, cleanup } = broadcastFixture("saved-host");
  vi.mocked(invoke).mockResolvedValue(historyEntries("ssh ops@10.20.30.40"));
  setSetting(privacyModeSetting, true);
  try {
    await openHistory(terminal);
    const option = document.querySelector('[role="option"]')!;
    expect(option.textContent).not.toContain("10.20.30.40");
    expect(option.textContent).toMatch(/^ssh ops@/);
    const search = document.querySelector<HTMLInputElement>('[role="combobox"]')!;
    await act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    expect(input).toEqual(["ssh ops@10.20.30.40"]);
  } finally {
    setSetting(privacyModeSetting, false);
    cleanup();
    vi.mocked(invoke).mockReset();
  }
});

/** Command history entries used once each, newest first. */
function historyEntries(...commands: string[]) {
  const now = Date.now();
  return commands.map((command, index) => ({ command, count: 1, lastUsed: now - index * 1000 }));
}

async function openHistory(terminal: Terminal) {
  const mac = currentPlatform() === "mac";
  const event = new KeyboardEvent("keydown", {
    key: "H", code: "KeyH", shiftKey: true, metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true,
  });
  await act(async () => terminal.textarea!.dispatchEvent(event));
  expect(event.defaultPrevented).toBe(true);
}

it("only hands explicit image-only pastes to the enabled Terminal image action", async () => {
  const original = getSetting(terminalSetting);
  const pasteImage = vi.fn(async () => {});
  const { terminal, input, cleanup } = mountTerminal(undefined, pasteImage);
  try {
    await act(async () => pasteText(terminal, ""));
    expect(pasteImage).not.toHaveBeenCalled();

    act(() => setSetting(terminalSetting, { ...original, pasteImages: true }));
    expect(pasteImage).not.toHaveBeenCalled();
    await act(async () => pasteText(terminal, "text even when an image is also present", ["text/plain", "Files"]));
    expect(input).toEqual(["text even when an image is also present"]);
    expect(pasteImage).not.toHaveBeenCalled();
    await act(async () => pasteText(terminal, "", ["text/html", "Files"]));
    expect(pasteImage).not.toHaveBeenCalled();
    await act(async () => pasteText(terminal, "", ["Files"]));
    expect(pasteImage).toHaveBeenCalledTimes(1);
  } finally {
    cleanup();
    setSetting(terminalSetting, original);
  }
});

it("uses the native image fallback from the Paste menu only when there is no plain text", async () => {
  const original = getSetting(terminalSetting);
  setSetting(terminalSetting, { ...original, pasteImages: true });
  const pasteImage = vi.fn(async () => {});
  const { terminal, input, cleanup } = mountTerminal(undefined, pasteImage);
  try {
    vi.mocked(readText).mockResolvedValueOnce("first\nsecond");
    await openContextMenu(terminal);
    await chooseMenuItem("Paste");
    expect(pasteDialog()?.querySelector("h2")?.textContent).toBe("Paste 2 lines?");
    expect(pasteImage).not.toHaveBeenCalled();
    await answerPaste("Paste");
    expect(input).toEqual(["first\rsecond"]);

    vi.mocked(readText).mockRejectedValueOnce(new Error("No plain text"));
    await openContextMenu(terminal);
    await chooseMenuItem("Paste");
    expect(pasteImage).toHaveBeenCalledTimes(1);
  } finally {
    cleanup();
    vi.mocked(readText).mockReset();
    setSetting(terminalSetting, original);
  }
});

it("copies the selection on right-click and clears it, or pastes when nothing is selected", async () => {
  const original = getSetting(terminalSetting);
  setSetting(terminalSetting, { ...original, rightClick: "copyOrPaste", copyOnSelect: false });
  const mounted = mountTerminal();
  const { write, rightClick } = linkScreen(mounted);
  vi.mocked(writeText).mockResolvedValue(undefined);
  vi.mocked(readText).mockResolvedValue("pasted");
  try {
    await write("Build passed");
    act(() => mounted.terminal.select(6, 0, 6));
    await rightClick(0);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("passed");
    expect(mounted.terminal.hasSelection()).toBe(false);
    expect(readText).not.toHaveBeenCalled();

    await rightClick(0);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    await vi.waitFor(() => expect(mounted.input).toEqual(["pasted"]));
    expect(writeText).toHaveBeenCalledTimes(1);
  } finally {
    mounted.cleanup();
    vi.mocked(writeText).mockReset();
    vi.mocked(readText).mockReset();
    setSetting(terminalSetting, original);
  }
});

it("does nothing on right-click when set to, and still shows the menu of a link", async () => {
  const original = getSetting(terminalSetting);
  // Copy on select would copy the selection 150 ms later, on a slow machine
  // during the checks below.
  setSetting(terminalSetting, { ...original, rightClick: "none", copyOnSelect: false });
  const mounted = mountTerminal();
  const { write, hover, rightClick } = linkScreen(mounted);
  vi.mocked(writeText).mockResolvedValue(undefined);
  vi.mocked(readText).mockResolvedValue("pasted");
  try {
    await write(osc8("https://example.com/real", "Build report"));
    await write("no link here\r\n");
    act(() => mounted.terminal.select(0, 1, 7));
    hover(1);
    await rightClick(1);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(readText).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
    expect(mounted.terminal.getSelection()).toBe("no link");
    expect(mounted.input).toEqual([]);

    hover(0);
    await rightClick(0);
    expect(menuItem("Copy link address")).toBeDefined();
    expect(menuItem("Paste")).toBeUndefined();
  } finally {
    mounted.cleanup();
    vi.mocked(writeText).mockReset();
    vi.mocked(readText).mockReset();
    setSetting(terminalSetting, original);
  }
});

it.each(["paste", "copyOrPaste", "none"] as const)(
  "opens the whole Terminal menu with Shift+F10 when right-click is set to %s, so highlights stay reachable",
  async (rightClick) => {
    const original = getSetting(terminalSetting);
    setSetting(terminalSetting, { ...original, rightClick });
    const { terminal, input, cleanup } = mountTerminal();
    try {
      await act(async () => new Promise<void>((resolve) => terminal.write("timeout a", resolve)));
      act(() => terminal.select(0, 0, 7));
      const shiftF10 = new KeyboardEvent("keydown", { key: "F10", code: "F10", shiftKey: true, bubbles: true, cancelable: true });
      await act(async () => terminal.textarea!.dispatchEvent(shiftF10));
      expect(shiftF10.defaultPrevented).toBe(true);
      expect(menuItem("Paste")).toBeDefined();
      expect(menuItem("Highlight selection")?.getAttribute("aria-disabled")).toBeNull();
      expect(input).toEqual([]);
    } finally {
      cleanup();
      setSetting(terminalSetting, original);
    }
  },
);

describe("a program that reports the mouse", () => {
  const sgrReport = (data: string) => data.startsWith("\x1b[<") && /^\d+;\d+;\d+[Mm]$/.test(data.slice(3));

  it.each(["menu", "paste", "copyOrPaste", "none"] as const)(
    "gets right-clicks, clicks and the wheel while right-click is set to %s",
    async (rightClick) => {
      const original = getSetting(terminalSetting);
      setSetting(terminalSetting, { ...original, rightClick });
      const mounted = mountTerminal();
      const { write, click, rightClick: secondaryClick, wheel } = linkScreen(mounted);
      vi.mocked(readText).mockResolvedValue("pasted");
      try {
        await write("\x1b[?1000h\x1b[?1006h");
        await secondaryClick(0);
        expect(document.querySelector('[role="menu"]')).toBeNull();
        expect(readText).not.toHaveBeenCalled();
        expect(mounted.input.filter((data) => data.startsWith("\x1b[<2;"))).toHaveLength(2);
        click(0);
        expect(mounted.input.filter((data) => data.startsWith("\x1b[<0;"))).toHaveLength(2);
        await wheel(0, { deltaY: -40, deltaMode: WheelEvent.DOM_DELTA_PIXEL });
        expect(mounted.input.some((data) => data.startsWith("\x1b[<64;"))).toBe(true);
        expect(mounted.input.every(sgrReport)).toBe(true);
      } finally {
        mounted.cleanup();
        vi.mocked(readText).mockReset();
        setSetting(terminalSetting, original);
      }
    },
  );

  it("leaves Shift with a right-click, click or wheel to the app", async () => {
    const mounted = mountTerminal();
    const { write, click, rightClick, wheel } = linkScreen(mounted);
    try {
      await write(Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\r\n"));
      await write("\x1b[?1002h\x1b[?1006h");
      const bottom = mounted.terminal.buffer.active.viewportY;
      expect(bottom).toBeGreaterThan(0);

      click(0, { shiftKey: true });
      await rightClick(0, { shiftKey: true });
      expect(menuItem("Paste")).toBeDefined();
      await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

      await wheel(0, { deltaY: -5, deltaMode: WheelEvent.DOM_DELTA_LINE, shiftKey: true });
      expect(mounted.terminal.buffer.active.viewportY).toBe(bottom - 5);
      // A mouse wheel with Shift held scrolls sideways on macOS.
      await wheel(0, { deltaX: 3, deltaMode: WheelEvent.DOM_DELTA_LINE, shiftKey: true });
      expect(mounted.terminal.buffer.active.viewportY).toBe(bottom - 2);
      expect(mounted.input).toEqual([]);
    } finally {
      mounted.cleanup();
    }
  });

  it("stops getting the mouse once it turns reporting off", async () => {
    const mounted = mountTerminal();
    const { write, rightClick } = linkScreen(mounted);
    try {
      await write("\x1b[?1000h\x1b[?1000l");
      await rightClick(0);
      expect(menuItem("Paste")).toBeDefined();
      expect(mounted.input).toEqual([]);
    } finally {
      mounted.cleanup();
    }
  });
});

it("opens the Terminal menu with Shift+F10 and moves focus to Find when selected", async () => {
  const { terminal, input, cleanup } = mountTerminal();
  const shiftF10 = new KeyboardEvent("keydown", { key: "F10", code: "F10", shiftKey: true, bubbles: true, cancelable: true });
  try {
    await act(async () => terminal.textarea!.dispatchEvent(shiftF10));
    expect(shiftF10.defaultPrevented).toBe(true);
    expect(document.activeElement?.closest('[role="menu"]')).not.toBeNull();
    const find = menuItem("Find");
    expect(find).toBeDefined();
    await act(async () => {
      find!.focus();
      find!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("Find in Terminal"));
    expect(input).toEqual([]);
  } finally {
    cleanup();
  }
});

it("clears the Terminal display and scrollback without typing a shell command", async () => {
  const { terminal, input, cleanup } = mountTerminal();
  try {
    await act(async () => new Promise<void>((resolve) => terminal.write("Old output\r\n$ ", resolve)));
    await openContextMenu(terminal);
    await chooseMenuItem("Clear screen");
    expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe("$ ");
    expect(input).toEqual([]);
  } finally {
    cleanup();
  }
});

it("folds and unfolds every command's output from the right-click menu", async () => {
  const { terminal, cleanup } = mountTerminal(createBroadcast());
  const marks = attachCommandMarks(terminal);
  const unregister = commandOutlines.register("source", { marks, reveal: () => false, rerun: () => false, rerunCommand: () => false });
  const write = (text: string) => act(async () => new Promise<void>((resolve) => terminal.write(text, resolve)));
  const shown = () => Array.from({ length: 4 }, (_, i) => terminal.buffer.normal.getLine(i)?.translateToString(true));
  try {
    await write("\x1b]6973;prompt\x07$ ");
    marks.event({ type: "promptStart", promptId: 1 });
    await write("seq 2\r\n\x1b]6973;start;1;seq 2\x07");
    marks.event({ type: "commandStart", commandLine: "seq 2", trusted: true });
    await write("1\r\n2\r\n\x1b]6973;end;0\x07");
    marks.event({ type: "commandEnd", exitCode: 0 });
    await write("\x1b]6973;prompt\x07$ ");
    marks.event({ type: "promptStart", promptId: 2 });
    await write("");

    await openContextMenu(terminal);
    expect(menuItem("Unfold all command output")?.getAttribute("aria-disabled")).toBe("true");
    await chooseMenuItem("Fold all command output");
    expect(shown()).toEqual(["$ seq 2", "", "$ ", ""]);

    await openContextMenu(terminal);
    expect(menuItem("Fold all command output")?.getAttribute("aria-disabled")).toBe("true");
    await chooseMenuItem("Unfold all command output");
    expect(shown()).toEqual(["$ seq 2", "1", "2", "$ "]);
  } finally {
    unregister();
    marks.dispose();
    cleanup();
  }
});

it("uses a changed Find shortcut in an already open Terminal", () => {
  const { container, terminal, cleanup } = mountTerminal();
  const previous = getSetting(shortcutSetting);
  const mac = currentPlatform() === "mac";
  const dispatch = (key: string, code: string, modifiers: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true, ...modifiers });
    act(() => { terminal.textarea!.dispatchEvent(event); });
    return event.defaultPrevented;
  };

  try {
    setSetting(shortcutSetting, { find: { code: "KeyY", key: "Y", mods: mac ? ["meta", "shift"] : ["ctrl", "shift"] } });
    dispatch("f", "KeyF", mac ? { metaKey: true } : { ctrlKey: true, shiftKey: true });
    expect(container.querySelector('[aria-label="Find in Terminal"]')).toBeNull();
    expect(dispatch("Y", "KeyY", mac ? { metaKey: true, shiftKey: true } : { ctrlKey: true, shiftKey: true })).toBe(true);
    expect(container.querySelector('[aria-label="Find in Terminal"]')).not.toBeNull();
  } finally {
    setSetting(shortcutSetting, previous);
    cleanup();
  }
});

it("shows and opens the OSC 8 destination with the same click as a plain link", async () => {
  const { container, terminal, cleanup } = mountTerminal();
  try {
    const surface = terminal.element!.querySelector<HTMLElement>(".xterm-screen")!;
    surface.style.padding = "0px";
    const write = (text: string) => act(async () => new Promise<void>((resolve) => terminal.write(text, resolve)));
    const tooltip = () => container.querySelector('[role="tooltip"]')?.textContent;
    const mouse = (type: string, row: number) =>
      surface.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 4, clientY: 2 + row * 12 }));
    const hover = (row: number) => act(() => { mouse("mousemove", row); });
    const click = (row: number) => act(() => {
      mouse("mousedown", row);
      mouse("mouseup", row);
    });
    const link = (uri: string, name: string) => `\x1b]8;id=link;${uri}\x1b\\${name}\x1b]8;;\x1b\\\r\n`;

    await write("https://example.com/plain\r\n");
    await write(link("https://example.com/real?item=2", "Build report"));
    await write(link("mailto:help@example.com", "Support"));
    await write(link("file:///tmp/private", "Unsupported scheme"));
    await write(link("https://example.com/%xyz", "Malformed URI"));
    await write(link("https://example.com/a\u202Eb", "Direction control"));

    hover(0);
    expect(tooltip()).toBe("https://example.com/plain");
    click(0);
    expect(openUrl).toHaveBeenLastCalledWith("https://example.com/plain");

    hover(1);
    expect(tooltip()).toBe("https://example.com/real?item=2");
    click(1);
    expect(openUrl).toHaveBeenLastCalledWith("https://example.com/real?item=2");

    hover(2);
    expect(tooltip()).toBe("mailto:help@example.com");
    act(() => { mouse("mouseleave", 2); });
    expect(tooltip()).toBeUndefined();
    hover(1);
    hover(2);
    click(2);
    expect(openUrl).toHaveBeenLastCalledWith("mailto:help@example.com");

    for (const row of [3, 4, 5]) {
      hover(row);
      expect(tooltip()).toBeUndefined();
      click(row);
    }
    expect(openUrl).toHaveBeenCalledTimes(3);
  } finally {
    cleanup();
  }
});

/** Pointer events on the screen of `mountTerminal`'s Terminal, at column 1 of a row. */
function linkScreen({ container, terminal }: { container: HTMLElement; terminal: Terminal }) {
  const surface = terminal.element!.querySelector<HTMLElement>(".xterm-screen")!;
  surface.style.padding = "0px";
  const mouse = (type: string, row: number, init: MouseEventInit = {}) =>
    surface.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 4, clientY: 2 + row * 12, ...init }));
  return {
    write: (text: string) => act(async () => new Promise<void>((resolve) => terminal.write(text, resolve))),
    tooltip: () => container.querySelector('[role="tooltip"]')?.textContent,
    hover: (row: number) => act(() => { mouse("mousemove", row); }),
    click: (row: number, init: MouseEventInit = {}) => act(() => {
      mouse("mousedown", row, init);
      mouse("mouseup", row, init);
    }),
    rightClick: (row: number, init: MouseEventInit = {}) => act(async () => {
      mouse("mousedown", row, { button: 2, buttons: 2, ...init });
      mouse("mouseup", row, { button: 2, ...init });
      mouse("contextmenu", row, { button: 2, ...init });
    }),
    wheel: (row: number, init: WheelEventInit) => act(async () => {
      surface.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: 4, clientY: 2 + row * 12, ...init }));
    }),
  };
}

const osc8 = (uri: string, name: string) => `\x1b]8;id=link;${uri}\x1b\\${name}\x1b]8;;\x1b\\\r\n`;

it("opens a link only with Cmd or Ctrl held when the setting asks for it, and says so when pointed at", async () => {
  const original = getSetting(terminalSetting);
  setSetting(terminalSetting, { ...original, linkOpen: "modifierClick" });
  const mounted = mountTerminal();
  const { write, tooltip, hover, click } = linkScreen(mounted);
  vi.mocked(openUrl).mockClear();
  const mac = currentPlatform() === "mac";
  const modifier = mac ? { metaKey: true } : { ctrlKey: true };
  try {
    await write("https://example.com/plain\r\n");
    await write(osc8("https://example.com/real?item=2", "Build report"));

    hover(0);
    expect(tooltip()).toBe(`https://example.com/plain · ${mac ? "⌘" : "Ctrl"}-click to open`);
    click(0);
    click(0, { ...modifier, button: 1 });
    expect(openUrl).not.toHaveBeenCalled();
    click(0, modifier);
    expect(openUrl).toHaveBeenLastCalledWith("https://example.com/plain");

    hover(1);
    expect(tooltip()).toBe(`https://example.com/real?item=2 · ${mac ? "⌘" : "Ctrl"}-click to open`);
    click(1);
    expect(openUrl).toHaveBeenCalledTimes(1);
    click(1, modifier);
    expect(openUrl).toHaveBeenLastCalledWith("https://example.com/real?item=2");
  } finally {
    mounted.cleanup();
    setSetting(terminalSetting, original);
  }
});

it("opens a link or copies its address from the right-click menu, without the right-click opening it", async () => {
  const mounted = mountTerminal();
  const { write, hover, rightClick } = linkScreen(mounted);
  vi.mocked(openUrl).mockClear();
  vi.mocked(writeText).mockResolvedValue(undefined);
  try {
    await write(osc8("https://example.com/real?item=2", "Build report"));
    await write("no link here\r\n");

    hover(0);
    await rightClick(0);
    expect(openUrl).not.toHaveBeenCalled();
    await chooseMenuItem("Open link");
    expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://example.com/real?item=2");

    hover(0);
    await rightClick(0);
    await chooseMenuItem("Copy link address");
    expect(writeText).toHaveBeenCalledExactlyOnceWith("https://example.com/real?item=2");

    hover(1);
    await rightClick(1);
    expect(menuItem("Paste")).toBeDefined();
    expect(menuItem("Open link")).toBeUndefined();
    expect(menuItem("Copy link address")).toBeUndefined();
  } finally {
    mounted.cleanup();
    vi.mocked(writeText).mockReset();
  }
});

it("offers the link menu on a link even when right-click pastes", async () => {
  const original = getSetting(terminalSetting);
  setSetting(terminalSetting, { ...original, rightClick: "paste" });
  const mounted = mountTerminal();
  const { write, hover, rightClick } = linkScreen(mounted);
  vi.mocked(writeText).mockResolvedValue(undefined);
  vi.mocked(readText).mockResolvedValue("pasted");
  try {
    await write(osc8("mailto:help@example.com", "Support"));
    await write("no link here\r\n");

    hover(0);
    await rightClick(0);
    expect(menuItem("Paste")).toBeUndefined();
    await chooseMenuItem("Copy link address");
    expect(writeText).toHaveBeenCalledExactlyOnceWith("mailto:help@example.com");
    expect(readText).not.toHaveBeenCalled();

    hover(1);
    await rightClick(1);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(readText).toHaveBeenCalled();
    await vi.waitFor(() => expect(mounted.input).toEqual(["pasted"]));
  } finally {
    mounted.cleanup();
    vi.mocked(writeText).mockReset();
    vi.mocked(readText).mockReset();
    setSetting(terminalSetting, original);
  }
});

it("names an IP address by its stand-in in the right-click menu in privacy mode, but pings, connects to and copies the real one", async () => {
  const runAtPrompt = vi.fn(() => true);
  const quickConnect = vi.fn();
  const mounted = mountTerminal(undefined, undefined, undefined, { atEmptyPrompt: true, runAtPrompt, quickConnect });
  const { write, hover, rightClick } = linkScreen(mounted);
  vi.mocked(writeText).mockResolvedValue(undefined);
  const labels = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((entry) => entry.textContent!);
  try {
    setSetting(privacyModeSetting, true);
    await write("10.9.8.7 is up\r\n");
    hover(0);
    await rightClick(0);
    const [ping, connect] = labels();
    const [ip] = /(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+/.exec(ping ?? "") ?? [];
    expect(ping).toBe(`Ping ${ip}`);
    expect(connect).toBe(`Connect to ${ip}`);
    expect(document.querySelector('[role="menu"]')!.innerHTML).not.toContain("10.9.8.7");
    await chooseMenuItem(`Ping ${ip}`);
    expect(runAtPrompt).toHaveBeenCalledExactlyOnceWith("ping 10.9.8.7");
    await rightClick(0);
    await chooseMenuItem(`Connect to ${ip}`);
    expect(quickConnect).toHaveBeenCalledExactlyOnceWith({ address: "10.9.8.7", port: 22 });
    await rightClick(0);
    await chooseMenuItem("Copy address");
    expect(writeText).toHaveBeenCalledExactlyOnceWith("10.9.8.7");
  } finally {
    setSetting(privacyModeSetting, false);
    mounted.cleanup();
    vi.mocked(writeText).mockReset();
  }
});

it("pings an IP address at an empty prompt and opens a Quick connect to it from the right-click menu", async () => {
  const runAtPrompt = vi.fn(() => true);
  const quickConnect = vi.fn();
  const mounted = mountTerminal(undefined, undefined, undefined, { atEmptyPrompt: false, runAtPrompt, quickConnect });
  const { write, hover, rightClick } = linkScreen(mounted);
  vi.mocked(writeText).mockResolvedValue(undefined);
  const disabled = (label: string) => menuItem(label)?.getAttribute("aria-disabled") === "true";
  try {
    await write("192.0.2.10 is up\r\n");
    await write("2001:db8::7 is up\r\n");
    await write("0.0.0.0:22 LISTEN\r\n");
    await write("no address here\r\n");

    // A command is running or typed: Ping would type into it.
    hover(0);
    await rightClick(0);
    expect(disabled("Ping 192.0.2.10")).toBe(true);
    await chooseMenuItem("Connect to 192.0.2.10");
    expect(quickConnect).toHaveBeenCalledExactlyOnceWith({ address: "192.0.2.10", port: 22 });

    mounted.rerender({ atEmptyPrompt: true });
    hover(1);
    hover(0);
    await rightClick(0);
    expect(disabled("Ping 192.0.2.10")).toBe(false);
    await chooseMenuItem("Ping 192.0.2.10");
    expect(runAtPrompt).toHaveBeenCalledExactlyOnceWith("ping 192.0.2.10");

    hover(1);
    await rightClick(1);
    await chooseMenuItem("Copy address");
    expect(writeText).toHaveBeenCalledExactlyOnceWith("2001:db8::7");

    // Nothing answers at the unspecified address.
    hover(2);
    await rightClick(2);
    expect(disabled("Ping 0.0.0.0")).toBe(true);
    expect(disabled("Connect to 0.0.0.0")).toBe(true);
    await chooseMenuItem("Copy address");
    expect(writeText).toHaveBeenLastCalledWith("0.0.0.0");

    hover(3);
    await rightClick(3);
    expect(menuItem("Paste")).toBeDefined();
    expect(menuItem("Copy address")).toBeUndefined();
    expect(runAtPrompt).toHaveBeenCalledTimes(1);
    expect(quickConnect).toHaveBeenCalledTimes(1);
  } finally {
    mounted.cleanup();
    vi.mocked(writeText).mockReset();
  }
});

it("offers no Ping where the Terminal cannot tell an empty prompt", async () => {
  const mounted = mountTerminal();
  const { write, hover, rightClick } = linkScreen(mounted);
  try {
    await write("192.0.2.10 is up\r\n");
    hover(0);
    await rightClick(0);
    expect(menuItem("Copy address")).toBeDefined();
    expect(menuItem("Ping 192.0.2.10")).toBeUndefined();
    expect(menuItem("Connect to 192.0.2.10")).toBeUndefined();
  } finally {
    mounted.cleanup();
  }
});

it("shows the date and time of a selected Unix timestamp", async () => {
  const original = getSetting(terminalSetting);
  setSetting(terminalSetting, { ...original, copyOnSelect: false });
  const { container, terminal, cleanup } = mountTerminal();
  const timestamp = () => container.querySelector('[aria-label="Unix time"]')?.textContent;
  try {
    await act(async () => new Promise<void>((resolve) => terminal.write("at 1700000000123 ms\r\nid 12345\r\n", resolve)));
    act(() => terminal.select(3, 0, 13));
    await vi.waitFor(() => expect(timestamp()).toContain("2023-11-14 22:13:20.123 UTC"));
    act(() => terminal.select(3, 1, 5));
    await vi.waitFor(() => expect(timestamp()).toBeUndefined());
  } finally {
    cleanup();
    setSetting(terminalSetting, original);
  }
});

describe("the time column", () => {
  const column = (container: HTMLElement) => container.querySelector<HTMLElement>(".terminal-time-column");
  const rowLabels = (container: HTMLElement) =>
    [...column(container)?.querySelectorAll(".terminal-time-row") ?? []].map((row) => row.textContent);
  const at = (hours: number, minutes: number, seconds: number) => new Date(2026, 10, 29, hours, minutes, seconds).getTime();

  it("shows when each row's output arrived once turned on, blank on a wrapped line's later rows", async () => {
    const original = getSetting(terminalSetting);
    setSetting(terminalSetting, { ...original, timeColumn: "clock" });
    const { container, terminal, times, cleanup } = mountTerminal(undefined, undefined, undefined, { outputTimes: true });
    const write = (text: string) => act(async () => new Promise<void>((resolve) => terminal.write(text, resolve)));
    try {
      expect(column(container)?.hidden).toBe(false);
      times.arrived(at(9, 30, 1));
      await write("$ make\r\n");
      times.arrived(at(9, 30, 4));
      await write(`compiling ${"x".repeat(terminal.cols)}\r\ndone\r\n$ `);
      await vi.waitFor(() => expect(rowLabels(container).slice(0, 6)).toEqual(["09:30:01", "09:30:04", "", "09:30:04", "09:30:04", ""]));
      expect(rowLabels(container)).toHaveLength(terminal.rows);
    } finally {
      cleanup();
      setSetting(terminalSetting, original);
    }
  });

  it("takes no room while off, or for a Terminal whose backend reports no arrival times", async () => {
    const original = getSetting(terminalSetting);
    const off = mountTerminal(undefined, undefined, undefined, { outputTimes: true });
    try {
      expect(column(off.container)?.hidden).toBe(true);
      expect(rowLabels(off.container)).toEqual([]);
    } finally {
      off.cleanup();
    }
    setSetting(terminalSetting, { ...original, timeColumn: "clock" });
    const unreported = mountTerminal();
    try {
      expect(column(unreported.container)?.hidden).toBe(true);
    } finally {
      unreported.cleanup();
      setSetting(terminalSetting, original);
    }
  });

  it("counts from the command above each row when set to, and goes away when turned off", async () => {
    const original = getSetting(terminalSetting);
    setSetting(terminalSetting, { ...original, timeColumn: "sinceCommand" });
    const { container, terminal, times, cleanup } = mountTerminal(undefined, undefined, undefined, { outputTimes: true });
    const write = (text: string) => act(async () => new Promise<void>((resolve) => terminal.write(text, resolve)));
    const started = at(10, 0, 0);
    const commands = [{ line: 0, startedAt: started }];
    times.followCommands({ commands: () => commands, subscribe: () => () => {} });
    try {
      times.arrived(started - 5_000);
      await write("$ ");
      times.arrived(started + 200);
      await write("sleep 2; date\r\n");
      times.arrived(started + 2_300);
      await write("Sun Nov 29\r\n");
      // The prompt row came before any command, so it says the time of day.
      await vi.waitFor(() => expect(rowLabels(container).slice(0, 2)).toEqual(["09:59:55", "+2.3s"]));
      act(() => setSetting(terminalSetting, { ...getSetting(terminalSetting), timeColumn: "off" }));
      expect(column(container)?.hidden).toBe(true);
      expect(rowLabels(container)).toEqual([]);
    } finally {
      cleanup();
      setSetting(terminalSetting, original);
    }
  });
});

it("offers Back to bottom once the user scrolls up, says when output arrives, and follows the output again from it", async () => {
  const { container, terminal, cleanup } = mountTerminal();
  const button = () => [...container.querySelectorAll("button")].find((element) => /back to bottom/i.test(element.getAttribute("aria-label") ?? ""));
  const buffer = () => terminal.buffer.active;
  const write = (text: string) => act(async () => new Promise<void>((resolve) => terminal.write(text, resolve)));
  const lines = (count: number, from: number) => Array.from({ length: count }, (_, i) => `${from + i}\r\n`).join("");
  try {
    await write(lines(60, 1));
    expect(button()).toBeUndefined();

    const scrollable = terminal.element!.querySelector(".xterm-scrollable-element")!;
    act(() => {
      for (let notch = 0; notch < 5; notch++) {
        scrollable.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, bubbles: true, cancelable: true }));
      }
    });
    const top = buffer().viewportY;
    expect(top).toBeLessThan(buffer().baseY);
    expect(button()?.getAttribute("aria-label")).toBe("Back to bottom");

    await write(lines(10, 61));
    expect(buffer().viewportY).toBe(top);
    expect(button()?.getAttribute("aria-label")).toBe("New output, back to bottom");
    expect(button()?.textContent).toContain("New output");

    act(() => button()!.click());
    expect(buffer().viewportY).toBe(buffer().baseY);
    expect(button()).toBeUndefined();
    expect(document.activeElement).toBe(terminal.textarea);
    await write(lines(10, 71));
    expect(buffer().viewportY).toBe(buffer().baseY);
  } finally {
    cleanup();
  }
});

it("applies appearance settings to an open Terminal without losing its output", async () => {
  const original = getSetting(terminalSetting);
  const { container, terminal, cleanup } = mountTerminal();
  try {
    await act(async () => new Promise<void>((resolve) => terminal.write("Existing output", resolve)));
    const appearance = {
      fontWeight: 700,
      lineHeight: 1.5,
      letterSpacing: 2,
      cursorStyle: "underline" as const,
      cursorBlink: false,
      wordSeparator: " /",
    };
    act(() => setSetting(terminalSetting, { ...original, ...appearance }));
    expect(terminal.options).toMatchObject(appearance);
    expect(container.querySelector(".xterm")).toBe(terminal.element);
    expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe("Existing output");
  } finally {
    cleanup();
    setSetting(terminalSetting, original);
  }
});

it("zooms the open Terminal with Ctrl or Cmd and wheel, within the saved font-size limits", () => {
  const original = getSetting(terminalSetting);
  setSetting(terminalSetting, { ...original, fontSize: 31 });
  const { terminal, cleanup } = mountTerminal();
  const wheel = (deltaY: number, mods: WheelEventInit = {}) => {
    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY, ...mods });
    act(() => terminal.element!.dispatchEvent(event));
    return event.defaultPrevented;
  };
  try {
    wheel(-100);
    expect(terminal.options.fontSize).toBe(31);

    expect(wheel(-100, { ctrlKey: true })).toBe(true);
    expect(wheel(-100, { ctrlKey: true })).toBe(true);
    expect(terminal.options.fontSize).toBe(32);
    expect(getSetting(terminalSetting).fontSize).toBe(32);

    act(() => setSetting(terminalSetting, { ...original, fontSize: 9 }));
    expect(wheel(100, { metaKey: true })).toBe(true);
    expect(wheel(100, { metaKey: true })).toBe(true);
    expect(terminal.options.fontSize).toBe(8);
    expect(getSetting(terminalSetting).fontSize).toBe(8);
  } finally {
    cleanup();
    setSetting(terminalSetting, original);
  }
});

it("zooms by as much as a trackpad pinch moves, not a step per event", () => {
  const original = getSetting(terminalSetting);
  setSetting(terminalSetting, { ...original, fontSize: 13 });
  const { terminal, cleanup } = mountTerminal();
  const pinchWheel = (deltaY: number) => {
    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY, ctrlKey: true });
    act(() => terminal.element!.dispatchEvent(event));
    return event.defaultPrevented;
  };
  /** WebKit's gesture events: `scale` since the gesture began. */
  const gesture = (type: string, scale: number) => {
    const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { scale });
    act(() => terminal.element!.dispatchEvent(event));
    return event.defaultPrevented;
  };
  try {
    // Chromium: a pinch is Ctrl+wheel in small pixel steps; 10 px make one font-size step.
    expect(pinchWheel(-4)).toBe(true);
    expect(pinchWheel(-4)).toBe(true);
    expect(terminal.options.fontSize).toBe(13);
    pinchWheel(-4);
    expect(terminal.options.fontSize).toBe(14);
    pinchWheel(12);
    expect(terminal.options.fontSize).toBe(13);

    // WebKit: pinching out to 1.5 times is ln(1.5) / 0.1 = 4 steps, and back in to where it began.
    expect(gesture("gesturestart", 1)).toBe(true);
    expect(gesture("gesturechange", 1.25)).toBe(true);
    gesture("gesturechange", 1.5);
    expect(terminal.options.fontSize).toBe(17);
    gesture("gesturechange", 1);
    gesture("gestureend", 1);
    expect(terminal.options.fontSize).toBe(13);
    expect(getSetting(terminalSetting).fontSize).toBe(13);
  } finally {
    cleanup();
    setSetting(terminalSetting, original);
  }
});

function broadcastFixture(historyHostId?: string) {
  const broadcast = createBroadcast();
  const inTab = vi.fn();
  const otherTab = vi.fn();
  const mounted = mountTerminal(broadcast, undefined, historyHostId);
  broadcast.updateWorkspace("source", ["work", "other"], ["source", "peer", "other-peer", "new-peer"]);
  const sourceWrite = vi.fn();
  const removeSource = broadcast.register("work", "source", sourceWrite);
  const removePeer = broadcast.register("work", "peer", inTab);
  broadcast.register("other", "other-peer", otherTab);
  broadcast.toggle("tab", "work");
  return { broadcast, sourceWrite, inTab, otherTab, removeSource, removePeer, ...mounted };
}

it("sends the focused Terminal's keys to live Broadcast recipients and keeps xterm's protocol replies local", async () => {
  const { terminal, input, inTab, otherTab, broadcast, cleanup } = broadcastFixture();
  const key = () => act(() => terminal.textarea!.dispatchEvent(new KeyboardEvent("keydown", {
    bubbles: true, cancelable: true, key: "x", code: "KeyX", keyCode: 88,
  })));

  try {
    key();
    await act(async () => new Promise<void>((resolve) => terminal.write("\x1b[6n", resolve)));
    expect(input).toEqual(["x", "\x1b[1;1R"]);
    expect(inTab.mock.calls).toEqual([["x"]]);
    expect(otherTab).not.toHaveBeenCalled();

    broadcast.toggle("window", "work");
    key();
    expect(inTab.mock.calls).toEqual([["x"], ["x"]]);
    expect(otherTab.mock.calls).toEqual([["x"]]);

    act(() => terminal.textarea!.blur());
    key();
    expect(inTab).toHaveBeenCalledTimes(2);
    expect(otherTab).toHaveBeenCalledTimes(1);
  } finally {
    cleanup();
  }
});

it("relays IME text committed by xterm as keyboard input", async () => {
  const { terminal, input, inTab, cleanup } = broadcastFixture();
  const textarea = terminal.textarea!;
  try {
    await act(async () => {
      textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      textarea.value = "终端";
      textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "终端" }));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(input).toEqual(["终端"]);
    expect(inTab.mock.calls).toEqual([["终端"]]);
  } finally {
    cleanup();
  }
});

describe("input method key fixes", () => {
  const userAgents = {
    mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
    windows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 Edg/130.0",
    linux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)",
  };
  const onPlatform = (platform: keyof typeof userAgents) =>
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgents[platform]);
  const keyEvent = (type: string, init: KeyboardEventInit) => new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
  const dispatch = (terminal: Terminal, event: Event) => {
    act(() => { terminal.textarea!.dispatchEvent(event); });
    return event;
  };
  /** What the web view inserts into xterm's textarea for a key or an input method's commit. */
  const insertText = (terminal: Terminal, text: string) => {
    terminal.textarea!.value += text;
    return dispatch(terminal, new InputEvent("input", { bubbles: true, composed: true, data: text, inputType: "insertText" }));
  };

  it("keeps a key the input method confirms away from the app's key handling", () => {
    onPlatform("mac");
    const onTerminalKey = vi.fn(() => false);
    const { terminal, input, cleanup } = mountTerminal(undefined, undefined, undefined, { onTerminalKey });
    try {
      // WebKit: the composition has already ended, but the Enter that confirmed it is still the IME's.
      dispatch(terminal, keyEvent("keydown", { key: "Enter", code: "Enter", keyCode: 229 }));
      expect(onTerminalKey).not.toHaveBeenCalled();
      expect(input).toEqual([]);

      dispatch(terminal, keyEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13 }));
      expect(onTerminalKey).toHaveBeenCalledTimes(1);
      expect(input).toEqual(["\r"]);
    } finally {
      cleanup();
    }
  });

  it("types the Chinese punctuation an input method makes of a punctuation key on Linux, and relays it", () => {
    onPlatform("linux");
    const { terminal, input, inTab, cleanup } = broadcastFixture();
    try {
      const comma = dispatch(terminal, keyEvent("keydown", { key: ",", code: "Comma", keyCode: 188 }));
      expect(comma.defaultPrevented).toBe(false);
      expect(input).toEqual([]);
      insertText(terminal, "，");
      dispatch(terminal, keyEvent("keyup", { key: ",", code: "Comma", keyCode: 188 }));
      expect(input).toEqual(["，"]);
      expect(inTab.mock.calls).toEqual([["，"]]);

      // Without an input method the key's keypress carries the character, typed once.
      dispatch(terminal, keyEvent("keydown", { key: ".", code: "Period", keyCode: 190 }));
      dispatch(terminal, keyEvent("keypress", { key: ".", code: "Period", charCode: 46, keyCode: 46 }));
      insertText(terminal, ".");
      dispatch(terminal, keyEvent("keyup", { key: ".", code: "Period", keyCode: 190 }));
      expect(input).toEqual(["，", "."]);
      expect(inTab.mock.calls).toEqual([["，"], ["."]]);
    } finally {
      cleanup();
    }
  });

  it("brings a scrolled-up Terminal back to the bottom for punctuation an input method types, like any typing", async () => {
    onPlatform("linux");
    const { terminal, input, cleanup } = mountTerminal();
    const buffer = () => terminal.buffer.active;
    try {
      await act(async () => new Promise<void>((resolve) =>
        terminal.write(Array.from({ length: 60 }, (_, i) => `${i}\r\n`).join(""), resolve)));
      const scrollable = terminal.element!.querySelector(".xterm-scrollable-element")!;
      act(() => { scrollable.dispatchEvent(new WheelEvent("wheel", { deltaY: -50, bubbles: true, cancelable: true })); });
      expect(buffer().viewportY).toBeLessThan(buffer().baseY);

      dispatch(terminal, keyEvent("keydown", { key: ",", code: "Comma", keyCode: 188 }));
      insertText(terminal, "，");
      expect(input).toEqual(["，"]);
      expect(buffer().viewportY).toBe(buffer().baseY);
      await act(async () => new Promise<void>((resolve) => terminal.write("more\r\n", resolve)));
      expect(buffer().viewportY).toBe(buffer().baseY);
    } finally {
      cleanup();
    }
  });

  it("types the punctuation key's own character on macOS and Windows without waiting", () => {
    onPlatform("windows");
    const { terminal, input, cleanup } = mountTerminal();
    try {
      const comma = dispatch(terminal, keyEvent("keydown", { key: ",", code: "Comma", keyCode: 188 }));
      expect(comma.defaultPrevented).toBe(true);
      expect(input).toEqual([","]);
    } finally {
      cleanup();
    }
  });

  it("types what an input method commits when Shift switches it to English on Windows, and relays it", () => {
    onPlatform("windows");
    const { terminal, input, inTab, cleanup } = broadcastFixture();
    try {
      dispatch(terminal, keyEvent("keydown", { key: "Shift", code: "ShiftLeft", keyCode: 16, shiftKey: true }));
      insertText(terminal, "nihao");
      dispatch(terminal, keyEvent("keyup", { key: "Shift", code: "ShiftLeft", keyCode: 16 }));
      expect(input).toEqual(["nihao"]);
      expect(inTab.mock.calls).toEqual([["nihao"]]);

      // A typed key is still sent once, though the web view inserts it too.
      dispatch(terminal, keyEvent("keydown", { key: "x", code: "KeyX", keyCode: 88 }));
      insertText(terminal, "x");
      expect(input).toEqual(["nihao", "x"]);
    } finally {
      cleanup();
    }
  });
});

describe("line editing keys and Option as Meta", () => {
  const userAgents = {
    mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
    linux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)",
  };
  const onPlatform = (platform: keyof typeof userAgents) =>
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgents[platform]);
  const press = (terminal: Terminal, init: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    act(() => { terminal.textarea!.dispatchEvent(event); });
    return event;
  };
  const left = { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 };
  const write = (terminal: Terminal, data: string) =>
    act(async () => new Promise<void>((resolve) => terminal.write(data, resolve)));

  it("moves by word and to the line's ends on macOS, and relays the keys to Broadcast", () => {
    onPlatform("mac");
    const { terminal, input, inTab, cleanup } = broadcastFixture();
    try {
      expect(press(terminal, { ...left, altKey: true }).defaultPrevented).toBe(true);
      press(terminal, { key: "ArrowRight", code: "ArrowRight", keyCode: 39, altKey: true });
      press(terminal, { key: "Backspace", code: "Backspace", keyCode: 8, altKey: true });
      expect(press(terminal, { ...left, metaKey: true }).defaultPrevented).toBe(true);
      press(terminal, { key: "ArrowRight", code: "ArrowRight", keyCode: 39, metaKey: true });
      expect(input).toEqual(["\x1bb", "\x1bf", "\x1b\x7f", "\x01", "\x05"]);
      expect(inTab.mock.calls).toEqual([["\x1bb"], ["\x1bf"], ["\x1b\x7f"], ["\x01"], ["\x05"]]);
    } finally {
      cleanup();
    }
  });

  it("sends Home for Cmd+Left to a full-screen program", async () => {
    onPlatform("mac");
    const { terminal, input, cleanup } = mountTerminal();
    try {
      await write(terminal, "\x1b[?1049h\x1b[?1h");
      press(terminal, { ...left, metaKey: true });
      expect(input).toEqual(["\x1bOH"]);
    } finally {
      cleanup();
    }
  });

  it("moves by word with Ctrl+Left at a Linux shell and leaves it to a full-screen program", async () => {
    onPlatform("linux");
    const { terminal, input, cleanup } = mountTerminal();
    try {
      press(terminal, { ...left, ctrlKey: true });
      await write(terminal, "\x1b[?1049h");
      press(terminal, { ...left, ctrlKey: true });
      expect(input).toEqual(["\x1bb", "\x1b[1;5D"]);
    } finally {
      cleanup();
    }
  });

  it("types Meta for Option with a letter once Option as Meta is on", () => {
    onPlatform("mac");
    const previous = getSetting(terminalSetting);
    const { terminal, input, cleanup } = mountTerminal();
    try {
      act(() => setSetting(terminalSetting, { ...previous, optionAsMeta: true }));
      expect(press(terminal, { key: "∫", code: "KeyB", keyCode: 66, altKey: true }).defaultPrevented).toBe(true);
      expect(input).toEqual(["\x1bb"]);
    } finally {
      setSetting(terminalSetting, previous);
      cleanup();
    }
  });

  it("lets a Terminal shortcut on an Option chord win over Option as Meta", () => {
    onPlatform("mac");
    const previousPrefs = getSetting(terminalSetting);
    const previousShortcuts = getSetting(shortcutSetting);
    const { container, terminal, input, cleanup } = mountTerminal();
    try {
      act(() => {
        setSetting(terminalSetting, { ...previousPrefs, optionAsMeta: true });
        setSetting(shortcutSetting, { find: { code: "KeyF", key: "ƒ", mods: ["alt"] } });
      });
      press(terminal, { key: "ƒ", code: "KeyF", keyCode: 70, altKey: true });
      expect(container.querySelector('[aria-label="Find in Terminal"]')).not.toBeNull();
      expect(input).toEqual([]);
    } finally {
      setSetting(shortcutSetting, previousShortcuts);
      setSetting(terminalSetting, previousPrefs);
      cleanup();
    }
  });
});

describe("Ctrl+C copying a selection, and Paste selection", () => {
  const userAgents = {
    mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
    windows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Edg/120.0",
    linux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)",
  };
  const onPlatform = (platform: keyof typeof userAgents) =>
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgents[platform]);
  const press = (terminal: Terminal, init: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    act(() => { terminal.textarea!.dispatchEvent(event); });
    return event;
  };
  const ctrlC = { key: "c", code: "KeyC", keyCode: 67, ctrlKey: true };
  const write = (terminal: Terminal, data: string) =>
    act(async () => new Promise<void>((resolve) => terminal.write(data, resolve)));

  /** Mounts on `platform` with Ctrl+C copying `on`, the screen showing "Build passed". */
  async function mount(platform: keyof typeof userAgents, ctrlCCopies: boolean) {
    onPlatform(platform);
    const previous = getSetting(terminalSetting);
    setSetting(terminalSetting, { ...previous, copyOnSelect: false, ctrlCCopies });
    vi.mocked(writeText).mockResolvedValue(undefined);
    const mounted = mountTerminal();
    await write(mounted.terminal, "Build passed");
    return {
      ...mounted,
      cleanup() {
        mounted.cleanup();
        vi.mocked(writeText).mockReset();
        vi.mocked(readText).mockReset();
        setSetting(terminalSetting, previous);
      },
    };
  }

  it.each(["windows", "linux"] as const)("copies the selection with Ctrl+C on %s, then interrupts once nothing is selected", async (platform) => {
    const { terminal, input, cleanup } = await mount(platform, true);
    try {
      act(() => terminal.select(6, 0, 6));
      expect(press(terminal, ctrlC).defaultPrevented).toBe(true);
      expect(writeText).toHaveBeenCalledExactlyOnceWith("passed");
      expect(input).toEqual([]);
      expect(terminal.hasSelection()).toBe(false);

      press(terminal, ctrlC);
      expect(input).toEqual(["\x03"]);
      expect(writeText).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
    }
  });

  it("interrupts with Ctrl+C over a selection while the setting is off", async () => {
    const { terminal, input, cleanup } = await mount("linux", false);
    try {
      act(() => terminal.select(6, 0, 6));
      press(terminal, ctrlC);
      expect(input).toEqual(["\x03"]);
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it("keeps Ctrl+C an interrupt on macOS whatever the setting", async () => {
    const { terminal, input, cleanup } = await mount("mac", true);
    try {
      act(() => terminal.select(6, 0, 6));
      press(terminal, ctrlC);
      expect(input).toEqual(["\x03"]);
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it.each([
    { platform: "mac" as const, chord: { key: "V", code: "KeyV", keyCode: 86, metaKey: true, shiftKey: true } },
    { platform: "linux" as const, chord: { key: "V", code: "KeyV", keyCode: 86, ctrlKey: true, altKey: true, shiftKey: true } },
  ])("types the selection at the prompt with its shortcut on $platform, leaving the clipboard alone", async ({ platform, chord }) => {
    const { terminal, input, cleanup } = await mount(platform, false);
    try {
      expect(press(terminal, chord).defaultPrevented).toBe(true);
      expect(input).toEqual([]);

      act(() => terminal.select(6, 0, 6));
      press(terminal, chord);
      expect(input).toEqual(["passed"]);
      expect(readText).not.toHaveBeenCalled();
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it("offers Paste selection in the Terminal menu, through the paste rules", async () => {
    const { terminal, input, cleanup } = await mount("linux", false);
    try {
      await openContextMenu(terminal);
      expect(menuItem("Paste selection")?.getAttribute("aria-disabled")).toBe("true");
      await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

      await write(terminal, "\r\nsecond line");
      act(() => terminal.selectLines(0, 1));
      await openContextMenu(terminal);
      await chooseMenuItem("Paste selection");
      // Two lines ask first, as a clipboard paste does.
      expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe("Paste 2 lines?");
      expect(input).toEqual([]);
      expect(readText).not.toHaveBeenCalled();
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });
});

const pasteDialog = () => document.querySelector<HTMLElement>('[role="dialog"]');

function pasteText(terminal: Terminal, text: string, types: string[] = ["text/plain"]) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { getData: () => text, types } });
  act(() => terminal.textarea!.dispatchEvent(event));
}

async function answerPaste(label: string) {
  const button = [...pasteDialog()!.querySelectorAll("button")].find((node) => node.textContent === label);
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

it.each([
  { text: "first\nsecond", expected: "first\rsecond", multiline: true, title: "Paste 2 lines?" },
  { text: "first\nsec\u202Eond", expected: "first\rsec\u202Eond", multiline: false, title: "Paste text with invisible characters?" },
])("asks once before Broadcasting $title", async ({ text, expected, multiline, title }) => {
  const original = getSetting(terminalSetting);
  setSetting(terminalSetting, { ...original, confirmMultilinePaste: multiline });
  const { terminal, input, inTab, otherTab, broadcast, cleanup } = broadcastFixture();
  broadcast.toggle("window", "work");

  try {
    await act(async () => new Promise<void>((resolve) => terminal.write("\x1b[?2004h", resolve)));
    pasteText(terminal, text);
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(pasteDialog()?.querySelector("h2")?.textContent).toBe(title);
    if (!multiline) expect(pasteDialog()?.querySelector("mark")?.title).toBe("Line 2, column 4");
    expect(input).toEqual([]);
    expect(inTab).not.toHaveBeenCalled();
    expect(otherTab).not.toHaveBeenCalled();

    await answerPaste("Cancel");
    expect(pasteDialog()).toBeNull();
    expect(input).toEqual([]);
    expect(inTab).not.toHaveBeenCalled();
    expect(otherTab).not.toHaveBeenCalled();

    pasteText(terminal, text);
    await answerPaste("Paste");
    expect(pasteDialog()).toBeNull();
    // Each in its own bracketed-paste mode: only the source turned it on.
    expect(input).toEqual(["\x1b[200~" + expected + "\x1b[201~"]);
    expect(inTab.mock.calls).toEqual([[expected]]);
    expect(otherTab.mock.calls).toEqual([[expected]]);
  } finally {
    cleanup();
    setSetting(terminalSetting, original);
  }
});

describe("answering the paste confirmation with edited text", () => {
  const edit = (value: string) => act(() => {
    const field = pasteDialog()!.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });

  it("pastes the edited lines joined into one, without Enter, to the Terminal and its Broadcast peers", async () => {
    const { terminal, input, inTab, otherTab, cleanup } = broadcastFixture();
    try {
      pasteText(terminal, "cd /tmp &&\nls");
      edit("cd /var/log &&\n  ls -la");
      await answerPaste("Join into one line");
      expect(pasteDialog()).toBeNull();
      expect(input).toEqual(["cd /var/log && ls -la"]);
      expect(inTab.mock.calls).toEqual([["cd /var/log && ls -la"]]);
      expect(otherTab).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it("sends the edited text line by line, each with Enter, to the Terminal and its Broadcast peers", async () => {
    const original = getSetting(timedSendSetting);
    setSetting(timedSendSetting, { intervalMs: 10 });
    const { terminal, input, sourceWrite, inTab, otherTab, cleanup } = broadcastFixture();
    try {
      pasteText(terminal, "one\ntwo");
      edit("uptime\nwhoami");
      await answerPaste("Send line by line");
      expect(pasteDialog()).toBeNull();
      await vi.waitFor(() => expect(sourceWrite.mock.calls).toEqual([["uptime\r"], ["whoami\r"]]));
      expect(inTab.mock.calls).toEqual([["uptime\r"], ["whoami\r"]]);
      expect(otherTab).not.toHaveBeenCalled();
      expect(input).toEqual([]);
    } finally {
      for (const run of timedSends.store.getState().runs) run.cancel();
      cleanup();
      setSetting(timedSendSetting, original);
    }
  });

  it("refuses to send line by line once Browse mode is on", async () => {
    const original = getSetting(timedSendSetting);
    setSetting(timedSendSetting, { intervalMs: 10 });
    const { terminal, sourceWrite, inTab, cleanup } = broadcastFixture();
    for (let visible = toastStore.getState().visible; visible.length; visible = toastStore.getState().visible) {
      visible.forEach(({ id }) => toastStore.getState().dismiss(id));
    }
    const shown: string[] = [];
    const stopWatching = toastStore.subscribe(({ visible }, before) => {
      for (const toast of visible) if (!before.visible.includes(toast)) shown.push(toast.message(i18n.t));
    });
    try {
      pasteText(terminal, "one\ntwo");
      act(() => { terminal.textarea!.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true, cancelable: true, key: "M", code: "KeyM", ctrlKey: true, shiftKey: true,
      })); });
      await answerPaste("Send line by line");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(sourceWrite).not.toHaveBeenCalled();
      expect(inTab).not.toHaveBeenCalled();
      expect(shown).toContain(i18n.t("terminal.browse.inputBlocked"));
    } finally {
      stopWatching();
      for (const run of timedSends.store.getState().runs) run.cancel();
      cleanup();
      setSetting(timedSendSetting, original);
    }
  });
});

it("pastes a single line without its trailing line break to the Terminal and its Broadcast peers", async () => {
  const { terminal, input, inTab, otherTab, cleanup } = broadcastFixture();
  try {
    pasteText(terminal, "uptime\r\n");
    expect(pasteDialog()).toBeNull();
    expect(input).toEqual(["uptime"]);
    expect(inTab.mock.calls).toEqual([["uptime"]]);
    expect(otherTab).not.toHaveBeenCalled();
  } finally {
    cleanup();
  }
});

it("asks before a single line with a dangerous command goes to several Terminals, but not to one", async () => {
  const { terminal, input, inTab, broadcast, cleanup } = broadcastFixture();
  try {
    pasteText(terminal, "sudo reboot\r\n");
    expect(pasteDialog()?.textContent).toContain("sudo reboot");
    expect(input).toEqual([]);
    expect(inTab).not.toHaveBeenCalled();
    await answerPaste("Paste");
    expect(input).toEqual(["sudo reboot"]);
    expect(inTab.mock.calls).toEqual([["sudo reboot"]]);

    broadcast.stop();
    pasteText(terminal, "sudo reboot");
    expect(pasteDialog()).toBeNull();
    expect(input).toEqual(["sudo reboot", "sudo reboot"]);
  } finally {
    cleanup();
  }
});

it("pastes several lines into a full-screen program without asking, unless a Broadcast peer is at its shell", async () => {
  const { terminal, input, inTab, broadcast, removePeer, cleanup } = broadcastFixture();
  try {
    await act(async () => new Promise<void>((resolve) => terminal.write("\x1b[?1049h", resolve)));
    pasteText(terminal, "first\nsecond");
    expect(pasteDialog()?.querySelector("h2")?.textContent).toBe("Paste 2 lines?");
    await answerPaste("Cancel");
    expect(input).toEqual([]);

    removePeer();
    broadcast.register("work", "peer", inTab, () => false, () => true);
    pasteText(terminal, "first\nsecond");
    expect(pasteDialog()).toBeNull();
    expect(input).toEqual(["first\rsecond"]);
    expect(inTab.mock.calls).toEqual([["first\rsecond"]]);

    broadcast.stop();
    pasteText(terminal, "third\nfourth");
    expect(pasteDialog()).toBeNull();
    expect(input).toEqual(["first\rsecond", "third\rfourth"]);

    await act(async () => new Promise<void>((resolve) => terminal.write("\x1b[?1049l", resolve)));
    pasteText(terminal, "fifth\nsixth");
    expect(pasteDialog()?.querySelector("h2")?.textContent).toBe("Paste 2 lines?");
    await answerPaste("Cancel");
  } finally {
    cleanup();
  }
});

it("does not add new or reconnected peers to a paste that is awaiting approval", async () => {
  const { terminal, input, inTab, otherTab, broadcast, removePeer, cleanup } = broadcastFixture();
  const reconnected = vi.fn();
  const newlyConnected = vi.fn();
  broadcast.toggle("window", "work");

  try {
    pasteText(terminal, "first\nsecond");
    expect(pasteDialog()).not.toBeNull();

    removePeer();
    broadcast.register("work", "peer", reconnected);
    broadcast.register("work", "new-peer", newlyConnected);
    await answerPaste("Paste");
    expect(input).toEqual(["first\rsecond"]);
    expect(otherTab.mock.calls).toEqual([["first\rsecond"]]);
    expect(inTab).not.toHaveBeenCalled();
    expect(reconnected).not.toHaveBeenCalled();
    expect(newlyConnected).not.toHaveBeenCalled();
  } finally {
    cleanup();
  }
});

it("drops a pending Broadcast paste if the source shell restarts before confirmation", async () => {
  const { terminal, input, inTab, broadcast, removeSource, cleanup } = broadcastFixture();
  try {
    pasteText(terminal, "first\nsecond");
    expect(pasteDialog()).not.toBeNull();

    removeSource();
    broadcast.register("work", "source", vi.fn());
    await answerPaste("Paste");
    expect(input).toEqual([]);
    expect(inTab).not.toHaveBeenCalled();
  } finally {
    cleanup();
  }
});

it("decorates wrapped keywords in the normal buffer without changing selected text", async () => {
  const { terminal, cleanup } = mountTerminal();
  const decorate = vi.spyOn(terminal, "registerDecoration");
  const write = (text: string) => act(async () => new Promise<void>((resolve) => terminal.write(text, resolve)));
  try {
    terminal.resize(10, 5);
    await write("终12345 ERROR");
    await vi.waitFor(() => expect(decorate).toHaveBeenCalledTimes(2));
    expect(decorate).toHaveBeenNthCalledWith(1, expect.objectContaining({
      x: 8, width: 2, foregroundColor: appThemes.light.terminal.red,
    }));
    expect(decorate).toHaveBeenNthCalledWith(2, expect.objectContaining({
      x: 0, width: 3, foregroundColor: appThemes.light.terminal.red,
    }));

    act(() => terminal.select(8, 0, 5));
    expect(terminal.getSelection()).toBe("ERROR");

    await write("\x1b[?1049h\x1b[HERROR");
    expect(terminal.buffer.active.type).toBe("alternate");
    expect(decorate.mock.calls.every(([{ marker }]) => marker.isDisposed)).toBe(true);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(decorate).toHaveBeenCalledTimes(2);

    await write("\x1b[?1049l");
    await vi.waitFor(() => expect(decorate).toHaveBeenCalledTimes(4));
  } finally {
    cleanup();
  }
});

it("skips a long logical line even if its first screen row contains a keyword", async () => {
  const { terminal, cleanup } = mountTerminal();
  const decorate = vi.spyOn(terminal, "registerDecoration");
  try {
    terminal.resize(40, 5);
    await act(async () => new Promise<void>((resolve) =>
      terminal.write("ERROR " + "x".repeat(1_000) + "\r\nWARN", resolve)));
    act(() => terminal.scrollToTop());
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(decorate.mock.calls.every(([{ marker }]) => marker.isDisposed)).toBe(true);

    act(() => terminal.scrollToBottom());
    const activeDecorations = () => decorate.mock.calls.map(([options]) => options).filter(({ marker }) => !marker.isDisposed);
    await vi.waitFor(() => expect(activeDecorations()).toEqual([expect.objectContaining({
      x: 0, width: 4, foregroundColor: appThemes.light.terminal.yellow,
    })]));
    expect(decorate.mock.calls.every(([{ foregroundColor }]) => foregroundColor !== appThemes.light.terminal.red)).toBe(true);
  } finally {
    cleanup();
  }
});

async function openFind(terminal: Terminal) {
  // A found match is selected, which copies it.
  vi.mocked(writeText).mockResolvedValue(undefined);
  const mac = currentPlatform() === "mac";
  await act(async () => terminal.textarea!.dispatchEvent(new KeyboardEvent("keydown", {
    key: "f", code: "KeyF", bubbles: true, cancelable: true, ...(mac ? { metaKey: true } : { ctrlKey: true, shiftKey: true }),
  })));
  return document.querySelector<HTMLInputElement>('[aria-label="Find in Terminal"]')!;
}

async function typeQuery(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const findStatus = (container: HTMLElement) => container.querySelector('[role="search"] [aria-live]')?.textContent;
const findOption = (label: string) => document.querySelector<HTMLButtonElement>(`[role="search"] button[aria-label="${label}"]`)!;

it("finds matches with each search option and remembers the options in Terminal settings", async () => {
  const original = getSetting(terminalSetting);
  const { container, terminal, cleanup } = mountTerminal();
  try {
    await act(async () => new Promise<void>((resolve) => terminal.write("error Error errors\r\nterror", resolve)));
    const input = await openFind(terminal);
    await typeQuery(input, "error");
    await vi.waitFor(() => expect(findStatus(container)).toBe("1 of 4"));

    await act(async () => findOption("Match case").click());
    expect(findOption("Match case").getAttribute("aria-pressed")).toBe("true");
    await vi.waitFor(() => expect(findStatus(container)).toMatch(/ of 3$/));
    expect(getSetting(terminalSetting).searchCaseSensitive).toBe(true);
    await act(async () => findOption("Match case").click());

    await act(async () => findOption("Match whole word").click());
    await vi.waitFor(() => expect(findStatus(container)).toMatch(/ of 2$/));
    expect(getSetting(terminalSetting).searchWholeWord).toBe(true);
    await act(async () => findOption("Match whole word").click());

    await typeQuery(input, "e\\w+s");
    await vi.waitFor(() => expect(findStatus(container)).toBe("No results"));
    await act(async () => findOption("Use regular expression").click());
    await vi.waitFor(() => expect(findStatus(container)).toBe("1 of 1"));
    expect(getSetting(terminalSetting).searchRegex).toBe(true);
  } finally {
    cleanup();
    setSetting(terminalSetting, original);
  }
});

it("reports an invalid regular expression in the find bar instead of failing", async () => {
  const original = getSetting(terminalSetting);
  setSetting(terminalSetting, { ...original, searchRegex: true });
  const { container, terminal, cleanup } = mountTerminal();
  try {
    await act(async () => new Promise<void>((resolve) => terminal.write("error(1)", resolve)));
    const input = await openFind(terminal);
    expect(findOption("Use regular expression").getAttribute("aria-pressed")).toBe("true");
    await typeQuery(input, "error(");
    expect(findStatus(container)).toBe("Invalid regular expression");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    expect(findStatus(container)).toBe("Invalid regular expression");

    await typeQuery(input, "error\\(");
    await vi.waitFor(() => expect(findStatus(container)).toBe("1 of 1"));
    expect(input.getAttribute("aria-invalid")).toBeNull();
  } finally {
    cleanup();
    setSetting(terminalSetting, original);
  }
});

it("fills the find bar with the selected text when it opens", async () => {
  const { container, terminal, cleanup } = mountTerminal();
  try {
    await act(async () => new Promise<void>((resolve) => terminal.write("alpha beta alpha", resolve)));
    act(() => terminal.select(0, 0, 5));
    const input = await openFind(terminal);
    expect(input.value).toBe("alpha");
    await vi.waitFor(() => expect(findStatus(container)).toBe("1 of 2"));
    // With no Command marks yet, find turns the scrollbar's ruler on for its matches.
    await vi.waitFor(() => expect(ruler).toContain(terminalSearchDecorations.matchOverviewRuler));
  } finally {
    cleanup();
  }
});

it("marks every match in the scrollbar beside the Command mark ticks", async () => {
  const { terminal, cleanup } = mountTerminal();
  const marks = attachCommandMarks(terminal);
  const colors = { running: "#2050e0", success: "#109040", failure: "#d02020", interrupted: "#707070" };
  const decorations = attachCommandDecorations(terminal, marks, { colors, enabled: true });
  const write = (text: string) => act(async () => new Promise<void>((resolve) => terminal.write(text, resolve)));
  try {
    await write("\x1b]6973;prompt\x07$ ");
    marks.event({ type: "promptStart", promptId: 1 });
    await write("grep -c needle\r\n\x1b]6973;start;1;grep -c needle\x07");
    marks.event({ type: "commandStart", commandLine: "grep -c needle", trusted: true });
    await write("needle\r\nhay\r\nneedle\r\n\x1b]6973;end;0\x07");
    marks.event({ type: "commandEnd", exitCode: 0 });
    await vi.waitFor(() => expect(ruler).toContain(colors.success));

    await typeQuery(await openFind(terminal), "needle");
    await vi.waitFor(() => expect(ruler).toEqual(expect.arrayContaining([
      colors.success, terminalSearchDecorations.matchOverviewRuler,
    ])));
  } finally {
    decorations.dispose();
    marks.dispose();
    cleanup();
  }
});

describe("programs writing the clipboard (OSC 52)", () => {
  const osc52 = (text: string, selection = "c") =>
    `\x1b]52;${selection};${btoa(Array.from(new TextEncoder().encode(text), (byte) => String.fromCharCode(byte)).join(""))}\x07`;

  async function screenWithMode(clipboardWrites: TerminalPrefs["clipboardWrites"]) {
    const original = getSetting(terminalSetting);
    setSetting(terminalSetting, { ...original, clipboardWrites, copyOnSelect: false });
    const mounted = mountTerminal();
    vi.mocked(writeText).mockResolvedValue(undefined);
    const write = (text: string) => act(async () => new Promise<void>((resolve) => mounted.terminal.write(text, resolve)));
    return {
      ...mounted,
      write,
      cleanup() {
        mounted.cleanup();
        vi.mocked(writeText).mockReset();
        setSetting(terminalSetting, original);
      },
    };
  }

  it("copies what a program sends while its Terminal is focused, by default", async () => {
    const { terminal, write, cleanup } = await screenWithMode(defaultTerminalPrefs.clipboardWrites);
    try {
      act(() => terminal.focus());
      await write(osc52("yanked in vim — ✓"));
      expect(writeText).toHaveBeenCalledExactlyOnceWith("yanked in vim — ✓");

      // tmux leaves the selection out.
      await write(osc52("from tmux", ""));
      expect(writeText).toHaveBeenLastCalledWith("from tmux");
    } finally {
      cleanup();
    }
  });

  it("ignores a program's copy while its Terminal or the window is not focused, in the default mode", async () => {
    const { terminal, write, cleanup } = await screenWithMode("focused");
    try {
      act(() => terminal.blur());
      await write(osc52("background job"));
      act(() => terminal.focus());
      vi.spyOn(document, "hasFocus").mockReturnValue(false);
      await write(osc52("another app is in front"));
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it("copies without focus when always allowed, and never when turned off", async () => {
    const always = await screenWithMode("always");
    try {
      act(() => always.terminal.blur());
      await always.write(osc52("always"));
      expect(writeText).toHaveBeenCalledExactlyOnceWith("always");
    } finally {
      always.cleanup();
    }

    const off = await screenWithMode("off");
    try {
      act(() => off.terminal.focus());
      await off.write(osc52("off"));
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      off.cleanup();
    }
  });

  it("never answers a request to read the clipboard", async () => {
    const { terminal, input, write, cleanup } = await screenWithMode("always");
    vi.mocked(readText).mockResolvedValue("secret");
    try {
      act(() => terminal.focus());
      await write("\x1b]52;c;?\x07\x1b]52;;?\x1b\\");
      await write("$ ");
      expect(readText).not.toHaveBeenCalled();
      expect(writeText).not.toHaveBeenCalled();
      expect(input).toEqual([]);
      expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe("$ ");
    } finally {
      cleanup();
      vi.mocked(readText).mockReset();
    }
  });

  it("drops a copy over the size limit, or one that is not valid text", async () => {
    const { terminal, write, cleanup } = await screenWithMode("always");
    try {
      act(() => terminal.focus());
      await write(osc52("x".repeat(maxClipboardWriteBytes + 1)));
      await write("\x1b]52;c;not base64!\x07");
      await write(`\x1b]52;c;${btoa("\xff\xfe")}\x07`);
      expect(writeText).not.toHaveBeenCalled();

      await write(osc52("x".repeat(maxClipboardWriteBytes)));
      expect(writeText).toHaveBeenCalledExactlyOnceWith("x".repeat(maxClipboardWriteBytes));
    } finally {
      cleanup();
    }
  });

  it("copies nothing while a moved tab's screen is restored", async () => {
    const { terminal, write, cleanup } = await screenWithMode("always");
    try {
      await act(() => restoreTerminalScreen(terminal, {
        grid: { cols: terminal.cols, rows: terminal.rows }, screen: `restored${osc52("from the old Window")}`, scrollOffset: 0,
      }, new AbortController().signal));
      expect(writeText).not.toHaveBeenCalled();

      await write(osc52("after the move"));
      expect(writeText).toHaveBeenCalledExactlyOnceWith("after the move");
    } finally {
      cleanup();
    }
  });
});

it("measures a Terminal for its size only while it is shown", () => {
  const propose = vi.spyOn(FitAddon.prototype, "proposeDimensions");
  const { terminal, cleanup } = mountTerminal();
  try {
    // jsdom lays nothing out: every element measures 0×0, like a pane in a hidden tab.
    propose.mockClear();
    act(() => resizeObservers.forEach((observed) => observed()));
    expect(propose).not.toHaveBeenCalled();
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
    propose.mockReturnValue({ cols: 100, rows: 40 });
    act(() => resizeObservers.forEach((observed) => observed()));
    expect(propose).toHaveBeenCalled();
    // A short screen history takes both at once.
    expect([terminal.cols, terminal.rows]).toEqual([100, 40]);
  } finally { cleanup(); }
});

describe("pointer while typing", () => {
  const hidden = (container: HTMLElement) => container.querySelector("[data-pointer-hidden]") !== null;
  const key = (terminal: Terminal, init: KeyboardEventInit) =>
    act(() => { terminal.textarea!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });
  const move = (terminal: Terminal, screenX: number, screenY: number) =>
    act(() => { terminal.element!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, screenX, screenY })); });

  it("hides once a key is typed and comes back when the mouse moves", () => {
    const { container, terminal, cleanup } = mountTerminal();
    try {
      move(terminal, 10, 10);
      expect(hidden(container)).toBe(false);
      key(terminal, { key: "a", code: "KeyA" });
      expect(hidden(container)).toBe(true);
      // The browser sends a move without moving when the screen scrolls under the pointer.
      move(terminal, 10, 10);
      expect(hidden(container)).toBe(true);
      move(terminal, 11, 10);
      expect(hidden(container)).toBe(false);
      key(terminal, { key: "Enter", code: "Enter" });
      expect(hidden(container)).toBe(true);
    } finally { cleanup(); }
  });

  it("stays for a modifier alone or an app shortcut, and when turned off", () => {
    const original = getSetting(terminalSetting);
    const { container, terminal, cleanup } = mountTerminal();
    try {
      key(terminal, { key: "Shift", code: "ShiftLeft", shiftKey: true });
      key(terminal, { key: "Meta", code: "MetaLeft", metaKey: true });
      key(terminal, { key: "c", code: "KeyC", metaKey: true });
      expect(hidden(container)).toBe(false);
      act(() => setSetting(terminalSetting, { ...original, hidePointerWhileTyping: false }));
      key(terminal, { key: "a", code: "KeyA" });
      expect(hidden(container)).toBe(false);
    } finally {
      cleanup();
      setSetting(terminalSetting, original);
    }
  });
});

describe("size overlay", () => {
  const overlay = (container: HTMLElement) => container.querySelector("[data-terminal-size]");
  function resize(size: { cols: number; rows: number }) {
    vi.mocked(FitAddon.prototype.proposeDimensions).mockReturnValue(size);
    act(() => resizeObservers.forEach((observed) => observed()));
  }
  function mountShown() {
    vi.spyOn(FitAddon.prototype, "proposeDimensions");
    const mounted = mountTerminal();
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
    resize({ cols: 100, rows: 40 });
    return mounted;
  }

  it("shows the columns and rows while the Terminal changes size, then goes away", () => {
    const { container, cleanup } = mountShown();
    try {
      // Measured first (the Terminal was just shown): nothing to point out.
      expect(overlay(container)).toBeNull();
      vi.useFakeTimers();
      resize({ cols: 120, rows: 45 });
      expect(overlay(container)?.textContent).toBe("120 × 45");
      act(() => vi.advanceTimersByTime(SIZE_OVERLAY_MS - 100));
      resize({ cols: 121, rows: 45 });
      expect(overlay(container)?.textContent).toBe("121 × 45");
      act(() => vi.advanceTimersByTime(SIZE_OVERLAY_MS - 1));
      expect(overlay(container)).not.toBeNull();
      act(() => vi.advanceTimersByTime(1));
      expect(overlay(container)).toBeNull();
    } finally {
      vi.useRealTimers();
      cleanup();
    }
  });

  it("stays away when turned off", () => {
    const original = getSetting(terminalSetting);
    setSetting(terminalSetting, { ...original, sizeOverlay: false });
    const { container, cleanup } = mountShown();
    try {
      resize({ cols: 120, rows: 45 });
      expect(overlay(container)).toBeNull();
    } finally {
      cleanup();
      setSetting(terminalSetting, original);
    }
  });
});

describe("Screen select", () => {
  const shortcut = { key: " ", code: "Space", ctrlKey: true, shiftKey: true };
  /** A key as the browser sends it: keydown, then keypress for a character. */
  const type = (terminal: Terminal, init: KeyboardEventInit) => {
    const down = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    act(() => { terminal.textarea!.dispatchEvent(down); });
    if (init.key?.length === 1 && !down.defaultPrevented) {
      act(() => { terminal.textarea!.dispatchEvent(new KeyboardEvent("keypress", { bubbles: true, cancelable: true, ...init, charCode: init.key!.charCodeAt(0) })); });
    }
    return down;
  };
  const letter = (key: string, shiftKey = false) => ({ key, code: `Key${key.toUpperCase()}`, keyCode: key.toUpperCase().charCodeAt(0), shiftKey });
  const write = (terminal: Terminal, data: string) =>
    act(async () => new Promise<void>((resolve) => terminal.write(data, resolve)));
  const labels = (container: HTMLElement) =>
    [...container.querySelectorAll(".terminal-screen-hint")].map((element) => element.textContent).sort();
  const status = (container: HTMLElement) =>
    [...container.querySelectorAll('[role="status"]')].find((element) => /label/i.test(element.textContent ?? ""))?.textContent;

  async function mount() {
    const previous = getSetting(terminalSetting);
    setSetting(terminalSetting, { ...previous, copyOnSelect: false });
    vi.mocked(writeText).mockResolvedValue(undefined);
    const mounted = mountTerminal();
    await write(mounted.terminal, "see https://example.com/x\r\nat /etc/hosts");
    return {
      ...mounted,
      cleanup() {
        mounted.cleanup();
        vi.mocked(writeText).mockReset();
        setSetting(terminalSetting, previous);
      },
    };
  }

  it("labels the screen's URLs and paths, copies and selects the one typed, then ends", async () => {
    const { container, terminal, input, cleanup } = await mount();
    try {
      expect(type(terminal, shortcut).defaultPrevented).toBe(true);
      // The nearest the bottom gets the first label.
      await vi.waitFor(() => expect(labels(container)).toEqual(["a", "s"]));
      expect(status(container)).toBe("Type a label to copy it, with Shift to paste it too. Esc cancels.");
      expect(terminal.textarea!.readOnly).toBe(true);

      type(terminal, letter("s"));
      expect(writeText).toHaveBeenCalledWith("https://example.com/x");
      expect(terminal.getSelection()).toBe("https://example.com/x");
      await vi.waitFor(() => expect(labels(container)).toEqual([]));
      expect(status(container)).toBeUndefined();
      expect(terminal.textarea!.readOnly).toBe(false);
      expect(input).toEqual([]);

      // What was chosen is the selection, so Paste selection types it.
      type(terminal, { key: "V", code: "KeyV", ctrlKey: true, altKey: true, shiftKey: true });
      expect(input).toEqual(["https://example.com/x"]);
    } finally {
      cleanup();
    }
  });

  it("copies and pastes the text of a label typed in upper case", async () => {
    const { container, terminal, input, cleanup } = await mount();
    try {
      type(terminal, shortcut);
      await vi.waitFor(() => expect(labels(container)).toHaveLength(2));
      type(terminal, letter("A", true));
      expect(writeText).toHaveBeenCalledWith("/etc/hosts");
      expect(input).toEqual(["/etc/hosts"]);
    } finally {
      cleanup();
    }
  });

  it("lets no key reach the shell until Esc ends it", async () => {
    const { container, terminal, input, cleanup } = await mount();
    try {
      type(terminal, shortcut);
      await vi.waitFor(() => expect(labels(container)).toHaveLength(2));
      // No label starts with q.
      expect(type(terminal, letter("q")).defaultPrevented).toBe(true);
      expect(input).toEqual([]);
      expect(labels(container)).toHaveLength(2);

      type(terminal, { key: "Escape", code: "Escape", keyCode: 27 });
      await vi.waitFor(() => expect(labels(container)).toEqual([]));
      expect(input).toEqual([]);
      expect(writeText).not.toHaveBeenCalled();
      type(terminal, letter("q"));
      expect(input).toEqual(["q"]);
    } finally {
      cleanup();
    }
  });

  it("does not start when nothing on the screen matches", async () => {
    const { container, terminal, cleanup } = mountTerminal();
    // Earlier tests' Copied toasts fill the visible slots and queue; clear them out.
    for (let visible = toastStore.getState().visible; visible.length; visible = toastStore.getState().visible) {
      visible.forEach(({ id }) => toastStore.getState().dismiss(id));
    }
    const shown: string[] = [];
    const stopWatching = toastStore.subscribe(({ visible }, before) => {
      for (const toast of visible) if (!before.visible.includes(toast)) shown.push(toast.message(i18n.t));
    });
    try {
      await write(terminal, "plain words only");
      type(terminal, shortcut);
      expect(status(container)).toBeUndefined();
      expect(terminal.textarea!.readOnly).toBe(false);
      expect(shown).toContain("Nothing on the screen to select.");
    } finally {
      stopWatching();
      cleanup();
    }
  });

  it("leaves the view and the scroll pin where they were", async () => {
    const { container, terminal, input, cleanup } = mountTerminal();
    const lines = (count: number, from: number) => Array.from({ length: count }, (_, i) => `/srv/log/${from + i}\r\n`).join("");
    try {
      await write(terminal, lines(60, 1));
      const scrollable = terminal.element!.querySelector(".xterm-scrollable-element")!;
      act(() => {
        for (let notch = 0; notch < 5; notch++) {
          scrollable.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, bubbles: true, cancelable: true }));
        }
      });
      const top = terminal.buffer.active.viewportY;
      expect(top).toBeLessThan(terminal.buffer.active.baseY);

      type(terminal, shortcut);
      await vi.waitFor(() => expect(labels(container).length).toBeGreaterThan(0));
      expect(terminal.buffer.active.viewportY).toBe(top);
      type(terminal, letter("a"));
      expect(terminal.buffer.active.viewportY).toBe(top);
      expect(input).toEqual([]);
      // Still unpinned: new output leaves the view alone.
      await write(terminal, lines(5, 61));
      expect(terminal.buffer.active.viewportY).toBe(top);
    } finally {
      cleanup();
    }
  });
});

describe("Browse mode", () => {
  const shortcut = { key: "M", code: "KeyM", ctrlKey: true, shiftKey: true };
  /** A key as the browser sends it: keydown, then keypress for a character. */
  const type = (terminal: Terminal, init: KeyboardEventInit) => {
    const down = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    act(() => { terminal.textarea!.dispatchEvent(down); });
    if (init.key?.length === 1 && !down.defaultPrevented) {
      act(() => { terminal.textarea!.dispatchEvent(new KeyboardEvent("keypress", { bubbles: true, cancelable: true, ...init, charCode: init.key!.charCodeAt(0) })); });
    }
    return down;
  };
  const letter = (key: string, shiftKey = false) => ({ key, code: `Key${key.toUpperCase()}`, keyCode: key.toUpperCase().charCodeAt(0), shiftKey });
  const escape = { key: "Escape", code: "Escape", keyCode: 27 };
  const write = (terminal: Terminal, data: string) =>
    act(async () => new Promise<void>((resolve) => terminal.write(data, resolve)));
  const numbered = (count: number, from = 1) => Array.from({ length: count }, (_, i) => `line ${from + i}\r\n`).join("");
  const hint = (container: HTMLElement) =>
    [...container.querySelectorAll('[role="status"]')].find((element) => /Esc leaves/.test(element.textContent ?? ""));
  const atBottom = (terminal: Terminal) => terminal.buffer.active.viewportY === terminal.buffer.active.baseY;

  async function mount() {
    const previous = getSetting(terminalSetting);
    setSetting(terminalSetting, { ...previous, copyOnSelect: false });
    vi.mocked(writeText).mockResolvedValue(undefined);
    const mounted = mountTerminal();
    return {
      ...mounted,
      cleanup() {
        mounted.cleanup();
        vi.mocked(writeText).mockReset();
        setSetting(terminalSetting, previous);
      },
    };
  }

  it("keeps the view still while output arrives, and leaves at the newest output", async () => {
    const { container, terminal, cleanup } = await mount();
    try {
      await write(terminal, numbered(40));
      expect(atBottom(terminal)).toBe(true);
      const top = terminal.buffer.active.viewportY;

      expect(type(terminal, shortcut).defaultPrevented).toBe(true);
      expect(hint(container)).toBeDefined();
      expect(terminal.textarea!.readOnly).toBe(true);
      await write(terminal, numbered(30, 41));
      expect(terminal.buffer.active.viewportY).toBe(top);

      type(terminal, escape);
      expect(hint(container)).toBeUndefined();
      expect(terminal.textarea!.readOnly).toBe(false);
      expect(atBottom(terminal)).toBe(true);
      await write(terminal, numbered(3, 71));
      expect(atBottom(terminal)).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("lets no key, paste or composed text reach the shell, until it ends", async () => {
    const { terminal, input, cleanup } = await mount();
    try {
      await write(terminal, numbered(3));
      type(terminal, shortcut);
      for (const key of ["j", "x", "a"]) expect(type(terminal, letter(key)).defaultPrevented).toBe(true);
      type(terminal, { key: "Enter", code: "Enter", keyCode: 13 });
      type(terminal, { key: "Tab", code: "Tab", keyCode: 9 });
      act(() => {
        const paste = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
        Object.defineProperty(paste, "clipboardData", { value: { getData: () => "rm -rf /", types: ["text/plain"] } });
        terminal.textarea!.dispatchEvent(paste);
      });
      act(() => terminal.paste("direct"));
      act(() => terminal.input("from an input method"));
      expect(input).toEqual([]);

      type(terminal, letter("q"));
      type(terminal, letter("x"));
      expect(input).toEqual(["x"]);
    } finally {
      cleanup();
    }
  });

  it("still answers a program's queries while it is on", async () => {
    const { terminal, input, cleanup } = await mount();
    try {
      type(terminal, shortcut);
      // Device status report: the cursor's position.
      await write(terminal, "\x1b[6n");
      expect(input).toEqual(["\x1b[1;1R"]);
    } finally {
      cleanup();
    }
  });

  it("moves a cursor by keyboard, selects from it and copies the selection", async () => {
    const { container, terminal, input, cleanup } = await mount();
    try {
      await write(terminal, "alpha beta\r\ngamma delta");
      type(terminal, shortcut);
      await vi.waitFor(() => expect(container.querySelector(".terminal-browse-cursor")).not.toBeNull());
      type(terminal, { key: "Home", code: "Home", keyCode: 36 });
      type(terminal, letter("v"));
      for (let step = 0; step < 4; step++) type(terminal, letter("l"));
      expect(terminal.getSelection()).toBe("gamma");
      type(terminal, letter("y"));
      expect(writeText).toHaveBeenCalledWith("gamma");

      // Nothing selected: the cursor's row.
      type(terminal, letter("v"));
      type(terminal, letter("k"));
      type(terminal, letter("v"));
      act(() => terminal.clearSelection());
      type(terminal, letter("y"));
      expect(writeText).toHaveBeenLastCalledWith("alpha beta");
      expect(input).toEqual([]);

      type(terminal, escape);
      await vi.waitFor(() => expect(container.querySelector(".terminal-browse-cursor")).toBeNull());
    } finally {
      cleanup();
    }
  });

  it("scrolls the view only to keep the cursor on it", async () => {
    const { terminal, cleanup } = await mount();
    try {
      await write(terminal, numbered(60));
      type(terminal, shortcut);
      const top = terminal.buffer.active.viewportY;
      type(terminal, letter("k"));
      expect(terminal.buffer.active.viewportY).toBe(top);
      type(terminal, letter("g"));
      expect(terminal.buffer.active.viewportY).toBe(0);
      type(terminal, letter("G", true));
      expect(atBottom(terminal)).toBe(true);
      type(terminal, { key: "PageUp", code: "PageUp", keyCode: 33 });
      expect(terminal.buffer.active.viewportY).toBeLessThan(top);
    } finally {
      cleanup();
    }
  });

  it("does not start on the alternate screen, and ends when a program takes it", async () => {
    const { container, terminal, cleanup } = await mount();
    for (let visible = toastStore.getState().visible; visible.length; visible = toastStore.getState().visible) {
      visible.forEach(({ id }) => toastStore.getState().dismiss(id));
    }
    const shown: string[] = [];
    const stopWatching = toastStore.subscribe(({ visible }, before) => {
      for (const toast of visible) if (!before.visible.includes(toast)) shown.push(toast.message(i18n.t));
    });
    try {
      await write(terminal, "\x1b[?1049h");
      type(terminal, shortcut);
      expect(hint(container)).toBeUndefined();
      expect(shown).toContain("Browse mode works on the normal screen, not in a full-screen program.");

      await write(terminal, "\x1b[?1049l");
      type(terminal, shortcut);
      expect(hint(container)).toBeDefined();
      await write(terminal, "\x1b[?1049h");
      expect(hint(container)).toBeUndefined();
      expect(terminal.textarea!.readOnly).toBe(false);
    } finally {
      stopWatching();
      cleanup();
    }
  });
});

describe("Snippet bar", () => {
  const library: Snippet[] = [
    { id: "status", name: "Status", command: "git status", group: null, hostIds: [], sendEnter: true },
    { id: "grep", name: "Find", command: "grep ${pattern:TODO} .", group: null, hostIds: [], sendEnter: true },
    { id: "wipe", name: "Wipe", command: "rm -rf build", group: null, hostIds: [], sendEnter: true },
  ];
  const toolbar = () => document.querySelector<HTMLElement>('[role="toolbar"][aria-label="Snippet bar"]');
  const barButton = (name: string) =>
    [...toolbar()!.querySelectorAll<HTMLButtonElement>("button[data-snippet]")].find((button) => button.textContent === name)!;
  const showBar = (shown: boolean) => act(() => setSetting(layoutSetting, {
    ...layoutSetting.defaults, snippetBar: { shown, snippetIds: library.map(({ id }) => id) },
  }));
  async function barFixture() {
    vi.mocked(invoke).mockImplementation(async (command) => command === "snippets_list" ? library : undefined);
    const fixture = broadcastFixture();
    showBar(true);
    // The library loads.
    await act(async () => {});
    return fixture;
  }
  const finish = (cleanup: () => void) => {
    cleanup();
    setSetting(layoutSetting, layoutSetting.defaults);
    vi.mocked(invoke).mockReset();
  };

  it("is hidden until it is turned on from the Terminal menu, and saved with the Window's layout", async () => {
    vi.mocked(invoke).mockImplementation(async (command) => command === "snippets_list" ? library : undefined);
    const { terminal, cleanup } = broadcastFixture();
    try {
      expect(toolbar()).toBeNull();
      await openContextMenu(terminal);
      const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find((entry) => entry.textContent === "Snippet bar");
      expect(item?.getAttribute("aria-checked")).toBe("false");
      await act(async () => item!.click());
      expect(getSetting(layoutSetting).snippetBar.shown).toBe(true);
      expect(toolbar()).not.toBeNull();
    } finally { finish(cleanup); }
  });

  it("runs a Snippet through the Terminal's runner: to its Broadcast audience, with its variables asked first", async () => {
    const { sourceWrite, inTab, cleanup } = await barFixture();
    try {
      await act(async () => barButton("Status").click());
      expect(sourceWrite.mock.calls).toEqual([["git status\r"]]);
      expect(inTab.mock.calls).toEqual([["git status\r"]]);
      await act(async () => barButton("Find").click());
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain("pattern");
      expect(sourceWrite).toHaveBeenCalledTimes(1);
    } finally { finish(cleanup); }
  });

  it("asks before a dangerous command, and refuses while the Terminal is in browse mode", async () => {
    const { sourceWrite, cleanup } = await barFixture();
    try {
      await act(async () => barButton("Wipe").click());
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain("rm -rf");
      expect(sourceWrite).not.toHaveBeenCalled();
      act(() => (document.activeElement as HTMLElement | null)?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" })));
      browseModes.set("source", () => {});
      await act(async () => barButton("Status").click());
      expect(sourceWrite).not.toHaveBeenCalled();
      expect(toastStore.getState().visible.map(({ message }) => message(i18n.t))).toContain(i18n.t("terminal.browse.inputBlocked"));
    } finally {
      browseModes.set("source", null);
      finish(cleanup);
    }
  });

  it("fits the Terminal to the height it leaves at once, with no size overlay", async () => {
    const propose = vi.spyOn(FitAddon.prototype, "proposeDimensions");
    const { container, terminal, cleanup } = broadcastFixture();
    try {
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
      propose.mockReturnValue({ cols: 100, rows: 40 });
      act(() => resizeObservers.forEach((observed) => observed()));
      expect([terminal.cols, terminal.rows]).toEqual([100, 40]);
      // The bar takes its rows before the browser paints, so the screen never sits under it.
      propose.mockReturnValue({ cols: 100, rows: 37 });
      showBar(true);
      expect([terminal.cols, terminal.rows]).toEqual([100, 37]);
      act(() => resizeObservers.forEach((observed) => observed()));
      expect(container.querySelector("[data-terminal-size]")).toBeNull();
      propose.mockReturnValue({ cols: 100, rows: 40 });
      showBar(false);
      expect([terminal.cols, terminal.rows]).toEqual([100, 40]);
      expect(container.querySelector("[data-terminal-size]")).toBeNull();
    } finally { finish(cleanup); }
  });
});
