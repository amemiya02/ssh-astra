import { invoke } from "@tauri-apps/api/core";
import { Terminal } from "@xterm/xterm";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { startI18n } from "@/i18n";
import type { TerminalEvent } from "@/lib/ipc/terminal";
import { getSetting, setSetting } from "@/lib/storage";
import { ThemeContext } from "@/theme/theme-context";
import { appearanceSetting } from "@/theme/theme";
import { appThemes } from "@/theme/themes";
import { echoLatencies } from "./echo-latency";
import type { LocalEchoMode } from "./local-echo";
import { OUTPUT_MERGE_MS } from "./output-merge";
import { TerminalSurface } from "./TerminalSurface";
import { terminalSetting } from "./terminal-prefs";

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
vi.mock("@tauri-apps/api/core", { spy: true });
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    onContextLoss() {}
    activate() { throw new Error("WebGL unavailable in jsdom"); }
    dispose() {}
  },
}));

beforeAll(startI18n);

async function mount(localEcho: LocalEchoMode = "on") {
  const original = getSetting(terminalSetting);
  setSetting(terminalSetting, { ...original, localEcho, commandHistory: false });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__TAURI_INTERNALS__", { transformCallback: () => 12 });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ addListener() {}, removeListener() {} }));
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(32 * 8);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(10);
  const openXterm = vi.spyOn(Terminal.prototype, "open");
  vi.mocked(invoke).mockResolvedValue(undefined);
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
        <TerminalSurface paneId="echo-pane" host={{ id: "host", name: "Test Host" }} label="Test Host"
          open={async (_size, onEvent) => { emit = onEvent; return 42; }} />
      </TooltipProvider>
    </ThemeContext.Provider>,
  ));
  const terminal = openXterm.mock.contexts[0];
  if (!(terminal instanceof Terminal)) throw new Error("Terminal did not open");
  const output = (text: string) => emit({ type: "output", data: new TextEncoder().encode(text) });
  const written = () => vi.mocked(invoke).mock.calls.flatMap(([command, args]) =>
    command === "terminal_write" ? [(args as { data: string }).data] : []).join("");
  const key = (key: string, keyCode: number) => act(() => {
    terminal.textarea!.dispatchEvent(new KeyboardEvent("keydown", { key, keyCode, bubbles: true, cancelable: true }));
  });
  const type = (text: string) => {
    for (const character of text) key(character, character.toUpperCase().charCodeAt(0));
  };
  /** What Local echo draws over the screen once xterm has rendered. */
  const predicted = async () => {
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    return [...container.querySelectorAll(".terminal-local-echo")].map((cell) => cell.textContent).join("");
  };
  const cursorShown = () => container.querySelector(".terminal-local-echo-cursor") !== null;
  const line = () => terminal.buffer.active.getLine(terminal.buffer.active.baseY + terminal.buffer.active.cursorY)?.translateToString(true);
  const receive = (text: string) => act(async () => {
    output(text);
    await new Promise((resolve) => setTimeout(resolve, OUTPUT_MERGE_MS * 2));
    await new Promise<void>((resolve) => terminal.write("", resolve));
  });
  const prompt = (id = 1) => act(async () => {
    emit({ type: "shellIntegration", event: { type: "availability", status: "available" } });
    output("\x1b]6973;prompt\x07$ \x1b]6973;input\x07\x1b[?2004h");
    emit({ type: "shellIntegration", event: { type: "promptStart", promptId: id } });
    await new Promise<void>((resolve) => terminal.write("", resolve));
  });
  return {
    container, terminal, key, type, predicted, cursorShown, line, receive, prompt, written,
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

it("shows typed characters faded until the Host echoes them, sending them unchanged", async () => {
  const { type, predicted, cursorShown, line, receive, prompt, written, close } = await mount();
  try {
    await prompt();
    type("ls");
    expect(written()).toBe("ls");
    expect(await predicted()).toBe("ls");
    expect(cursorShown()).toBe(true);
    // Nothing is written into the screen itself.
    expect(line()).toBe("$ ");
    await receive("l");
    expect(await predicted()).toBe("s");
    await receive("s");
    expect(await predicted()).toBe("");
    expect(cursorShown()).toBe(false);
    expect(line()).toBe("$ ls");
    expect(echoLatencies.get("echo-pane").latencyMs).toBeGreaterThan(0);
  } finally { close(); }
});

it("rolls back a prediction the Host denies and predicts nothing more until the next prompt", async () => {
  const { type, predicted, line, receive, prompt, close } = await mount();
  try {
    await prompt();
    const misses = echoLatencies.get("echo-pane").misses;
    type("ls");
    expect(await predicted()).toBe("ls");
    await receive("x");
    expect(await predicted()).toBe("");
    expect(line()).toBe("$ x");
    expect(echoLatencies.get("echo-pane").misses).toBe(misses + 1);
    type("y");
    expect(await predicted()).toBe("");
    await receive("sy\r\n");
    await prompt(2);
    type("a");
    expect(await predicted()).toBe("a");
  } finally { close(); }
});

it("confirms a prediction when the shell redraws the whole line, as zsh highlighting does", async () => {
  const { type, key, predicted, line, receive, prompt, close } = await mount();
  try {
    await prompt();
    const misses = echoLatencies.get("echo-pane").misses;
    type("ab");
    expect(await predicted()).toBe("ab");
    await receive("\r$ a\x1b[K");
    expect(await predicted()).toBe("b");
    await receive("\r$ ab\x1b[K");
    expect(await predicted()).toBe("");
    key("Backspace", 8);
    // Blanks over the deleted character and the real cursor.
    expect(await predicted()).toBe("  ");
    await receive("\r$ a\x1b[K");
    expect(await predicted()).toBe("");
    expect(line()).toBe("$ a");
    expect(echoLatencies.get("echo-pane").misses).toBe(misses);
  } finally { close(); }
});

it("does not take an accepted completion for a wrong prediction", async () => {
  const { container, terminal, type, predicted, line, receive, prompt, written, close } = await mount();
  try {
    setSetting(terminalSetting, { ...getSetting(terminalSetting), completionList: true });
    await prompt();
    type("gi");
    await receive("gi");
    expect(await predicted()).toBe("");
    const misses = echoLatencies.get("echo-pane").misses;
    await act(async () => {
      terminal.textarea!.dispatchEvent(new KeyboardEvent("keydown", {
        key: " ", keyCode: 32, code: "Space", ctrlKey: true, bubbles: true, cancelable: true,
      }));
      await import("./completion-catalog.json");
    });
    await vi.waitFor(() => expect(container.querySelector('[role="listbox"]')).not.toBeNull());
    act(() => {
      terminal.textarea!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
    });
    expect(written()).toBe("gi\x7f\x7f\x1b[200~git \x1b[201~");
    // The app's own input is never predicted.
    expect(await predicted()).toBe("");
    await receive("\b \b\b \bgit ");
    expect(line()).toBe("$ git ");
    expect(echoLatencies.get("echo-pane").misses).toBe(misses);
    type("s");
    expect(await predicted()).toBe("s");
  } finally { close(); }
});

it("predicts nothing on the alternate screen", async () => {
  const { type, predicted, receive, prompt, close } = await mount();
  try {
    await prompt();
    await receive("\x1b[?1049h");
    type("q");
    expect(await predicted()).toBe("");
  } finally { close(); }
});

it("predicts nothing at a password prompt after a command started", async () => {
  const { type, key, predicted, receive, prompt, written, close } = await mount();
  try {
    await prompt();
    type("sudo");
    await receive("sudo");
    key("Enter", 13);
    await receive("\r\n[sudo] password for tester: ");
    type("secret");
    expect(written()).toBe("sudo\rsecret");
    expect(await predicted()).toBe("");
  } finally { close(); }
});

it("draws nothing while Local echo is off", async () => {
  const { type, predicted, prompt, close } = await mount("off");
  try {
    await prompt();
    type("ls");
    expect(await predicted()).toBe("");
  } finally { close(); }
});
