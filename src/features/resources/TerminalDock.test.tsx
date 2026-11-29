import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { FilePanelDockContext } from "@/features/shell/file-panel-dock";
import { startI18n } from "@/i18n";
import { watchResources, type ResourceEvent, type ResourceSnapshot } from "@/lib/ipc/resources";
import { setSetting } from "@/lib/storage";
import type { ResourceHistories } from "./resource-history";
import { resourceSetting, type ResourceInterval } from "./resource-settings";
import { TerminalDock, type TerminalDockView } from "./TerminalDock";
import { paletteActions } from "@/features/palette/palette-actions";
import { commandOutlines } from "@/features/terminal/command-outline";

vi.mock("@/lib/ipc/resources", () => ({ watchResources: vi.fn() }));

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
});

it("watches only the visible Resource panel for the active Terminal and discards late snapshots", () => {
  const subscriptions: {
    id: number; interval: ResourceInterval; emit(event: ResourceEvent): void;
    stop(): void; setInterval(interval: ResourceInterval): void;
  }[] = [];
  vi.mocked(watchResources).mockImplementation((id, interval, emit) => {
    const stop = vi.fn();
    const setInterval = vi.fn();
    subscriptions.push({ id, interval, emit, stop, setInterval });
    return { stop, setInterval, setSections: vi.fn() };
  });
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const select = vi.fn();
  const histories: ResourceHistories = new Map();
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (terminalId: number | null, resources: boolean, collapsed = false, moving = false, generation = 0) =>
    act(() => root.render(
      <TooltipProvider>
        <FilePanelDockContext value={{ dock: "right", collapsed, collapse() {}, expand() {} }}>
          <TerminalDock paneId="pane" terminalId={terminalId} generation={generation} view={resources ? "resources" : "files"}
            paused={moving} onSelect={select}
            histories={histories}>
            <div>File listing</div>
          </TerminalDock>
        </FilePanelDockContext>
      </TooltipProvider>,
    ));

  try {
    render(1, false);
    expect(subscriptions).toHaveLength(0);
    const resourcesTab = Array.from(container.querySelectorAll('[role="tab"]'))
      .find((node) => node.textContent === "Resources")!;
    act(() => resourcesTab.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    expect(select).not.toHaveBeenCalled();
    act(() => resourcesTab.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(select).toHaveBeenCalledWith("resources");
    render(1, true);
    expect(subscriptions.map(({ id }) => id)).toEqual([1]);
    expect(subscriptions[0]?.interval).toBe(2);
    const interval = container.querySelector<HTMLSelectElement>('select[aria-label="Sampling interval"]')!;
    expect(Array.from(interval.options, (option) => option.value)).toEqual(["1", "2", "5"]);
    expect(interval.value).toBe("2");
    act(() => {
      interval.value = "5";
      interval.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(interval.value).toBe("5");
    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0]!.setInterval).toHaveBeenCalledExactlyOnceWith(5);
    act(() => subscriptions[0]!.emit({ type: "unsupported" }));
    expect(container.textContent).toContain("This system is unsupported.");

    render(1, true, true);
    expect(subscriptions[0]!.stop).toHaveBeenCalledOnce();
    act(() => setSetting(resourceSetting, { intervalSeconds: 1, expanded: [] }));
    expect(subscriptions[0]!.setInterval).toHaveBeenCalledOnce();
    render(2, true);
    act(() => subscriptions[0]!.emit({ type: "unsupported" }));
    expect(subscriptions.map(({ id }) => id)).toEqual([1, 2]);
    expect(subscriptions[1]?.interval).toBe(1);
    expect(container.textContent).not.toContain("This system is unsupported.");

    const snapshot: ResourceSnapshot = {
      cpuPercent: 12.5, cores: 4, load: [0.15, 0.25, 0.5],
      memory: { used: 2048, total: 4096 }, swap: { used: 0, total: 0 },
      disks: [{ mount: "/data files", used: 1024, total: 4096 }],
      network: [{ name: "eth0", receiveRate: 1024, sendRate: 2048 }],
      uptimeSeconds: 3601, processes: null, containers: null, gpus: null,
    };
    act(() => subscriptions[1]!.emit({ type: "snapshot", snapshot }));
    for (const value of ["12.5% · 4 cores", "0.15 / 0.25 / 0.5", "2 KiB / 4 KiB", "Swap", "/data files", "eth0", "RX 1 KiB/s · TX 2 KiB/s", "Uptime"]) {
      expect(container.textContent).toContain(value);
    }
    expect(container.textContent).toContain("Last five minutes");

    visibility.mockReturnValue("hidden");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(subscriptions[1]!.stop).toHaveBeenCalledOnce();
    visibility.mockReturnValue("visible");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    act(() => subscriptions[2]!.emit({ type: "snapshot", snapshot: { ...snapshot, cpuPercent: 32.5 } }));
    expect(container.querySelector('[aria-label="CPU ranged from 12.5% to 32.5% over the last five minutes"]')).not.toBeNull();

    render(2, true, false, false, 1);
    expect(subscriptions[2]!.stop).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain("/data files");
    act(() => subscriptions[3]!.emit({ type: "snapshot", snapshot: { ...snapshot, cpuPercent: 40 } }));
    expect(container.querySelector('[aria-label="CPU ranged from 40% to 40% over the last five minutes"]')).not.toBeNull();
    expect(subscriptions.map(({ id }) => id)).toEqual([1, 2, 2, 2]);

    render(2, true, false, true, 1);
    expect(subscriptions[3]!.stop).toHaveBeenCalledOnce();
    render(null, true);
    expect(subscriptions).toHaveLength(4);
  } finally {
    act(() => root.unmount());
    visibility.mockRestore();
  }
});

it("keeps the Command outline unmounted until it is the shown tab, and opens it from the palette", () => {
  const subscribe = vi.fn(() => () => {});
  const unregister = commandOutlines.register("pane", {
    marks: {
      commands: () => [], subscribe, outputText: () => undefined,
      canFold: () => false, folded: () => undefined, fold: () => false, unfold: () => false, foldAll: () => false, unfoldAll: () => false, screenText: () => "",
    },
    reveal: () => false,
    rerun: () => false,
    rerunCommand: () => false,
  });
  const select = vi.fn();
  const expand = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (view: TerminalDockView, collapsed = false) => act(() => root.render(
    <TooltipProvider>
      <FilePanelDockContext value={{ dock: "right", collapsed, collapse() {}, expand }}>
        <TerminalDock paneId="pane" terminalId={1} view={view} paused={false} onSelect={select} histories={new Map()}>
          <div>File listing</div>
        </TerminalDock>
      </FilePanelDockContext>
    </TooltipProvider>,
  ));
  const outline = () => container.querySelector('[aria-label="Command outline"]');

  try {
    render("files");
    expect(outline()).toBeNull();
    expect(subscribe).not.toHaveBeenCalled();
    const tab = Array.from(container.querySelectorAll('[role="tab"]')).find((node) => node.textContent === "Commands")!;
    act(() => tab.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(select).toHaveBeenLastCalledWith("outline");

    render("outline");
    expect(outline()).not.toBeNull();
    expect(subscribe).toHaveBeenCalledOnce();
    expect(container.querySelector('button[aria-label="Hide Command outline"]')).not.toBeNull();
    render("outline", true);
    expect(outline()).toBeNull();

    const show = paletteActions.list().find((action) => action.id === "terminal.commandOutline")!;
    expect(show.title).toBe("Show Command outline");
    act(() => show.run());
    expect(select).toHaveBeenLastCalledWith("outline");
    expect(expand).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    unregister();
  }
  expect(paletteActions.list().find((action) => action.id === "terminal.commandOutline")).toBeUndefined();
});

it("retries a failed Resource panel, offers Retry past the last try, and starts over after a reconnect", () => {
  vi.useFakeTimers();
  const subscriptions: { id: number; emit(event: ResourceEvent): void; stop(): void }[] = [];
  vi.mocked(watchResources).mockImplementation((id, _interval, emit) => {
    const subscription = { id, emit, stop: vi.fn(), setInterval: vi.fn(), setSections: vi.fn() };
    subscriptions.push(subscription);
    return subscription;
  });
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (terminalId: number | null, generation: number) => act(() => root.render(
    <TooltipProvider>
      <FilePanelDockContext value={{ dock: "right", collapsed: false, collapse() {}, expand() {} }}>
        <TerminalDock paneId="pane" terminalId={terminalId} generation={generation} view="resources"
          paused={false} onSelect={() => {}} histories={new Map()}>
          <div>File listing</div>
        </TerminalDock>
      </FilePanelDockContext>
    </TooltipProvider>,
  ));
  const retryButton = () => Array.from(container.querySelectorAll("button")).find((node) => node.textContent === "Retry");

  try {
    render(1, 0);
    act(() => subscriptions[0]!.emit({ type: "unavailable" }));
    expect(container.textContent).toContain("Could not read resources. Retrying (attempt 1 of 5)…");
    expect(retryButton()).toBeUndefined();
    act(() => vi.advanceTimersByTime(2000));
    expect(subscriptions).toHaveLength(2);
    for (const wait of [4000, 8000, 16000, 32000]) {
      act(() => subscriptions.at(-1)!.emit({ type: "unavailable" }));
      act(() => vi.advanceTimersByTime(wait));
    }
    expect(subscriptions).toHaveLength(6);
    act(() => subscriptions[5]!.emit({ type: "unavailable" }));
    expect(container.textContent).toContain("Could not read resources.");
    expect(container.textContent).not.toContain("Retrying");
    act(() => retryButton()!.click());
    expect(subscriptions).toHaveLength(7);
    expect(container.textContent).toContain("Reading resources…");

    act(() => subscriptions[6]!.emit({ type: "unavailable" }));
    render(null, 1);
    expect(subscriptions[6]!.stop).toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(60_000));
    expect(subscriptions).toHaveLength(7);
    render(1, 1);
    expect(subscriptions).toHaveLength(8);
    expect(container.textContent).toContain("Reading resources…");
  } finally {
    act(() => root.unmount());
    visibility.mockRestore();
    vi.useRealTimers();
  }
});
