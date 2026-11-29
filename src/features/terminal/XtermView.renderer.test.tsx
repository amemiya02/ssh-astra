import type { Terminal } from "@xterm/xterm";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { toastStore } from "@/features/toasts/toastStore";
import { startI18n } from "@/i18n";
import { ThemeContext } from "@/theme/theme-context";
import { appearanceSetting } from "@/theme/theme";
import { appThemes } from "@/theme/themes";
import { attachCommandDecorations } from "./command-decorations";
import { attachCommandMarks } from "./command-marks";
import { XtermView } from "./XtermView";

// Every test in this file shares one app run: the fallback to standard rendering lasts for the rest of it,
// so the tests that need graphics acceleration come before the one that loses it for good.

vi.hoisted(() => {
  // xterm checks for a canvas while its module loads.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

/** The parts of xterm's core a WebGL addon swaps renderers through. */
interface XtermCore {
  _store: { _isDisposed: boolean };
  _renderService: { setRenderer(renderer: unknown): void };
  _createRenderer(): unknown;
}

/** The graphics contexts the Terminals hold: one per live WebGL addon. */
const gpu = vi.hoisted(() => ({
  live: new Set<{ core?: XtermCore; loseContext(): void }>(),
  atlasClears: 0,
}));

const coreOf = (terminal: Terminal) => (terminal as unknown as { _core: XtermCore })._core;

vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    private lost: (() => void)[] = [];
    core?: XtermCore;
    onContextLoss(listener: () => void) {
      this.lost.push(listener);
      return { dispose: () => { this.lost = this.lost.filter((other) => other !== listener); } };
    }
    // Swap the renderer the way the real addon does, with xterm's own renderer standing in for WebGL.
    activate(terminal: Terminal) {
      const core = coreOf(terminal);
      this.core = core;
      core._renderService.setRenderer(core._createRenderer());
      gpu.live.add(this);
    }
    dispose() {
      const core = this.core;
      if (!gpu.live.delete(this) || !core || core._store._isDisposed) return;
      core._renderService.setRenderer(core._createRenderer());
    }
    clearTextureAtlas() { gpu.atlasClears += 1; }
    loseContext() { [...this.lost].forEach((listener) => listener()); }
  },
}));

beforeAll(startI18n);

/** The colours the scrollbar's overview ruler painted on its last draw. */
const ruler: string[] = [];

function mount(initial: { active: boolean; visible: boolean }) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ addListener() {}, removeListener() {} }));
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
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(32 * 8);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(10);

  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  let terminal!: Terminal;
  const render = ({ active, visible }: { active: boolean; visible: boolean }) => act(() => root.render(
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
      <TooltipProvider>
        <XtermView active={active} visible={visible} attach={(xterm) => {
          terminal = xterm;
          return () => {};
        }} />
      </TooltipProvider>
    </ThemeContext.Provider>,
  ));
  render(initial);
  return {
    terminal,
    render,
    unmount() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

const mounted: { unmount(): void }[] = [];
function mountTerminal(initial: { active: boolean; visible: boolean }) {
  const view = mount(initial);
  mounted.push(view);
  return view;
}

afterEach(() => {
  mounted.splice(0).forEach((view) => view.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("holds a graphics context only while the Terminal is shown", () => {
  const view = mountTerminal({ active: false, visible: false });
  expect(gpu.live.size).toBe(0);
  // An unfocused split in the shown tab is shown too.
  view.render({ active: false, visible: true });
  expect(gpu.live.size).toBe(1);
  view.render({ active: true, visible: true });
  expect(gpu.live.size).toBe(1);
  view.render({ active: false, visible: false });
  expect(gpu.live.size).toBe(0);
  view.unmount();
  mounted.length = 0;
  expect(gpu.live.size).toBe(0);
});

it("rebuilds the glyph cache of shown Terminals when the window comes back from the background", () => {
  mountTerminal({ active: true, visible: true });
  mountTerminal({ active: false, visible: false });
  gpu.atlasClears = 0;
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(gpu.atlasClears).toBe(0);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(gpu.atlasClears).toBe(1);
});

it("rebuilds a lost graphics context, then gives up on acceleration for the run with one notice, keeping every decoration", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(0);
  const fallbackNotices = () => toastStore.getState().visible
    .filter((toast) => toast.message(((key: string) => key) as never) === "terminal.renderer.fallback").length;
  const left = mountTerminal({ active: true, visible: true });
  const right = mountTerminal({ active: false, visible: true });
  const hidden = mountTerminal({ active: false, visible: false });
  const marks = attachCommandMarks(left.terminal);
  const colors = { running: "#2050e0", success: "#109040", failure: "#d02020", interrupted: "#707070" };
  const decorations = attachCommandDecorations(left.terminal, marks, { colors, enabled: true });
  const write = (text: string) => act(async () => new Promise<void>((resolve) => left.terminal.write(text, resolve)));
  const loseContextOf = (view: { terminal: Terminal }) => {
    const owner = [...gpu.live].find((context) => context.core === coreOf(view.terminal));
    expect(owner).toBeDefined();
    act(() => owner!.loseContext());
    return owner;
  };
  try {
    await write("\x1b]6973;prompt\x07$ ");
    marks.event({ type: "promptStart", promptId: 1 });
    await write("true\r\n\x1b]6973;start;1;true\x07");
    marks.event({ type: "commandStart", commandLine: "true", trusted: true });
    await write("\x1b]6973;end;0\x07");
    marks.event({ type: "commandEnd", exitCode: 0 });
    await vi.waitFor(() => expect(ruler).toContain(colors.success));
    expect(gpu.live.size).toBe(2);

    // A GPU reset loses both shown Terminals' contexts together: one incident, both rebuilt.
    const first = loseContextOf(left);
    vi.setSystemTime(200);
    loseContextOf(right);
    expect(gpu.live.size).toBe(2);
    expect(gpu.live.has(first!)).toBe(false);

    vi.setSystemTime(10_000);
    loseContextOf(left);
    expect(gpu.live.size).toBe(2);
    expect(fallbackNotices()).toBe(0);

    // A third incident within a minute: every Terminal uses standard rendering from now on.
    vi.setSystemTime(20_000);
    loseContextOf(right);
    expect(gpu.live.size).toBe(0);
    expect(fallbackNotices()).toBe(1);
    hidden.render({ active: true, visible: true });
    left.render({ active: false, visible: false });
    left.render({ active: false, visible: true });
    expect(gpu.live.size).toBe(0);
    expect(fallbackNotices()).toBe(1);

    // The Command mark survived both renderer swaps and still draws in the scrollbar.
    ruler.length = 0;
    await write("more output\r\n");
    left.terminal.refresh(0, left.terminal.rows - 1);
    await vi.waitFor(() => expect(ruler).toContain(colors.success));
    expect(marks.commands()).toHaveLength(1);
  } finally {
    decorations.dispose();
    marks.dispose();
  }
});
