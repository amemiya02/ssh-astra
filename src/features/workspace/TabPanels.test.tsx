import { invoke } from "@tauri-apps/api/core";
import { Terminal } from "@xterm/xterm";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { terminalSetting } from "@/features/terminal/terminal-prefs";
import { getSetting, setSetting } from "@/lib/storage";
import { startI18n } from "@/i18n";
import { appThemes } from "@/theme/themes";
import type { Host } from "@/lib/ipc/hosts";
import { TabPanels } from "./TabPanels";
import { TabStrip } from "./TabStrip";
import { createTabActivity, statusClearDelay } from "./tab-activity";
import { emptyTabs, newPane, tabNotifySettings, tabsReducer, type Pane, type TabsAction } from "./tabs";
import { WorkspaceDragContext } from "./WorkspaceDragContext";
import { workspaceSetting } from "./workspace-prefs";
import type { TerminalBrowse } from "@/features/terminal/XtermView";

const { testTerminals } = vi.hoisted(() => ({ testTerminals: new Set<Terminal>() }));

// Keep the real workspace and reducer while substituting a Terminal that can hold user input.
vi.mock("@/features/terminal/LocalTerminalView", () => ({
  LocalTerminalView: () => <input aria-label="Test terminal" />,
}));
vi.mock("@/features/terminal/XtermView", () => ({
  XtermView: ({ attach }: { attach(terminal: Terminal, links: { hover(): void }, browse: TerminalBrowse): () => void }) => {
    useEffect(() => {
      const terminal = new Terminal({ allowProposedApi: true });
      testTerminals.add(terminal);
      const detach = attach(terminal, { hover() {} }, { active: false, onChange: () => ({ dispose() {} }) });
      return () => {
        detach();
        testTerminals.delete(terminal);
        terminal.dispose();
      };
    }, [attach]);
    return null;
  },
}));
// The mocked XtermView leaves no ThemeProvider to need; the Command marks still read the painted theme.
vi.mock("@/theme/theme-context", async (original) => ({
  ...await original<typeof import("@/theme/theme-context")>(),
  useTheme: () => ({ theme: appThemes.light }),
}));

vi.mock("@tauri-apps/api/core", async (importOriginal) => {
  let nextTerminalId = 0;
  return {
    ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
    Channel: class<T> {
      constructor(public onmessage: (message: T) => void) {}
    },
    invoke: vi.fn(async (command: string) => command === "remote_terminal_open" ? { id: ++nextTerminalId, savedHost: true } : undefined),
  };
});

const local = (id: string) => newPane({ kind: "local-terminal" }, id);
let root: Root | undefined;
let container: HTMLDivElement | undefined;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  vi.mocked(invoke).mockClear();
  setSetting(workspaceSetting, workspaceSetting.defaults);
  setSetting(terminalSetting, terminalSetting.defaults);
});

function renderWorkspace(initialPane: Pane = local("a"), titleTemplate?: string) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  let state = emptyTabs;
  let paneNumbers = false;
  const activity = createTabActivity();
  function dispatch(action: TabsAction) {
    state = tabsReducer(state, action);
    activity.updateWorkspace(state.activeId, state.tabs.map((tab) => tab.id), tabNotifySettings(state.tabs));
    render();
  }
  function render() {
    root!.render(
      <TooltipProvider>
        <WorkspaceDragContext>
        <TabStrip
          activity={activity}
          tabs={state.tabs}
          hosts={[]}
          activeId={state.activeId}
          platform="mac"
          titleSource={titleTemplate === undefined ? "shell" : "template"}
          titleTemplate={titleTemplate}
          onActivate={(id) => dispatch({ type: "activate", id })}
          onTabAction={dispatch}
          onMove={() => {}}
          onNewLocalTerminal={() => {}}
          onNewLocalShell={() => {}}
          onSplit={() => {}}
          onRenamingChange={() => {}}
        />
        <TabPanels
          activity={activity}
          tabs={state.tabs}
          activeId={state.activeId}
          paneNumbers={paneNumbers}
          renderHome={() => null}
          onFocusPane={(paneId) => dispatch({ type: "focusPane", paneId })}
          onSplitPane={() => {}}
          onClosePane={(paneId) => dispatch({ type: "closePane", paneId })}
          onEditHost={() => {}}
          onConnectRestoredPane={(paneId) => dispatch({ type: "connectRestoredPane", paneId })}
          onTitleChange={() => {}}
          onLocalCwd={() => {}}
          onStatusChange={() => {}}
          onResizeSplit={(tabId, resize) => dispatch({ type: "resizeSplit", tabId, ...resize })}
          onPaneDrop={dispatch}
        />
        </WorkspaceDragContext>
      </TooltipProvider>,
    );
  }
  const send = (action: TabsAction) => act(() => dispatch(action));
  const showPaneNumbers = (shown: boolean) => act(() => {
    paneNumbers = shown;
    render();
  });
  send({ type: "open", tabId: "work", pane: initialPane });
  return { container, send, showPaneNumbers, activity, state: () => state };
}

function selectTabMenu(tabId: string, label: string) {
  act(() => document.getElementById(`tab-${tabId}`)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === label);
  expect(item, label).toBeDefined();
  act(() => item!.click());
}

describe("TabPanels", () => {
  it.each([
    ["Close other tabs", ["tab-anchor", "tab-locked"]],
    ["Close tabs to the right", ["tab-work", "tab-anchor", "tab-locked"]],
  ])("uses the selected tab as the anchor for %s and keeps locked tabs", (label, survivors) => {
    const { container, send } = renderWorkspace();
    for (const id of ["anchor", "locked", "right"]) {
      send({ type: "open", tabId: id, pane: local(id) });
    }
    send({ type: "setTabLocked", id: "locked", locked: true });

    selectTabMenu("anchor", label);

    expect([...container.querySelectorAll('[role="tab"][id^="tab-"]')].map((tab) => tab.id)).toEqual(survivors);
    expect(container.querySelector('[role="tab"][id^="tab-"][aria-selected="true"]')?.id).toBe("tab-anchor");
  });

  it("turns a Terminal tab's notifications on from its menu and tells the window's activity", () => {
    const { send, activity, state } = renderWorkspace();
    send({ type: "open", tabId: "transfers", pane: newPane({ kind: "transfers" }, "transfers-pane") });
    const openMenu = (tabId: string) => {
      act(() => document.getElementById(`tab-${tabId}`)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
      return [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')];
    };
    const item = (items: HTMLElement[], label: string) => items.find((item) => item.textContent === label);

    expect(item(openMenu("transfers"), "Notify when a command finishes")).toBeUndefined();
    act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

    const finish = item(openMenu("work"), "Notify when a command finishes")!;
    expect(finish.getAttribute("aria-checked")).toBe("false");
    act(() => finish.click());
    const items = openMenu("work");
    expect(item(items, "Notify when a command finishes")!.getAttribute("aria-checked")).toBe("true");
    act(() => item(items, "Notify on new output")!.click());

    expect(state().tabs.find((tab) => tab.id === "work")!.notify).toEqual({ finish: true, output: true });
    expect(activity.notification("work").notify).toEqual({ finish: true, output: true });
  });

  it("folds Host groups while keeping activity and navigates tabs in their displayed order", () => {
    vi.useFakeTimers();
    try {
      const host: Host = {
        id: "group-host", name: "Build server", address: "example.com", port: 22, user: "deploy",
        auth: { type: "password" }, jumpHost: null, groupId: null, forwards: [],
      };
      const remote = (id: string): Pane => ({
        ...newPane({ kind: "remote-terminal", host }, id), restoreConnection: "manual", status: "disconnected",
      });
      setSetting(workspaceSetting, { ...getSetting(workspaceSetting), tabOrientation: "vertical", groupTabsByHost: true });
      setSetting(terminalSetting, { ...getSetting(terminalSetting), bell: "flash" });
      const { container, send, activity } = renderWorkspace(remote("first"));
      send({ type: "open", tabId: "local", pane: local("local") });
      send({ type: "open", tabId: "second", pane: remote("second") });
      send({ type: "activate", id: "work" });
      const group = container.querySelector<HTMLButtonElement>('button[aria-label="Tabs for Build server"]')!;
      const first = document.getElementById("tab-work")!;
      const second = document.getElementById("tab-second")!;
      const panel = document.getElementById("tabpanel-work")!;
      expect(group.getAttribute("aria-expanded")).toBe("true");

      act(() => {
        group.click();
        activity.output("second");
        activity.bell("second");
      });

      expect(group.getAttribute("aria-expanded")).toBe("false");
      expect(group.getAttribute("aria-label")).toContain("Disconnected");
      expect(group.querySelector('[data-status="disconnected"]')).toBeTruthy();
      expect(second.closest("[hidden]")).toBeTruthy();
      expect(panel.hasAttribute("hidden")).toBe(false);
      expect(group.getAttribute("aria-label")).toContain("Unread Terminal output");
      expect(group.querySelector("[data-terminal-bell]")).toBeTruthy();

      act(() => group.click());
      first.focus();
      act(() => first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
      expect(document.activeElement).toBe(second);
      expect(second.getAttribute("aria-selected")).toBe("true");
      expect(second.querySelector("[data-unread-output]")).not.toBeNull();
      act(() => vi.advanceTimersByTime(statusClearDelay));
      expect(second.querySelector("[data-unread-output]")).toBeNull();

      selectTabMenu("second", "Close tabs below");
      expect([...container.querySelectorAll('[role="tab"][id^="tab-"]')].map(({ id }) => id)).toEqual(["tab-work", "tab-second"]);
      act(() => vi.runOnlyPendingTimers());
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens a separate remote Terminal for each duplicated pane on the same Host", async () => {
    const host: Host = {
      id: "test-host", name: "Test Host", address: "example.com", port: 22, user: "deploy",
      auth: { type: "password" }, jumpHost: null, groupId: null, forwards: [],
    };
    const remote = (id: string) => newPane({ kind: "remote-terminal", host }, id);
    const { container, send } = renderWorkspace(remote("a"));
    send({ type: "split", orientation: "horizontal", pane: remote("b") });
    await act(async () => {});
    vi.mocked(invoke).mockClear();

    selectTabMenu("work", "Duplicate tab");
    await act(async () => {});

    const opens = vi.mocked(invoke).mock.calls.filter(([command]) => command === "remote_terminal_open");
    expect(opens.map(([, args]) => (args as { hostId: string }).hostId)).toEqual([host.id, host.id]);
    expect(opens[0]![1]).toMatchObject({ onEvent: expect.any(Object) });
    expect((opens[0]![1] as { onEvent: unknown }).onEvent).not.toBe((opens[1]![1] as { onEvent: unknown }).onEvent);
    const sizes = vi.mocked(invoke).mock.calls.filter(([command]) => command === "terminal_resize");
    expect(sizes.map(([, args]) => (args as { id: number }).id)).toEqual([3, 4]);
    const copy = container.querySelector<HTMLElement>('[role="tabpanel"][id^="tabpanel-"]:not([hidden])')!;
    expect(copy.id).not.toBe("tabpanel-work");
    expect(copy.querySelectorAll('[role="group"]')).toHaveLength(2);
  });
  it("keeps open Terminals and their input mounted through nested splits, close and hide", () => {
    const { container, send } = renderWorkspace();
    const terminals = () => [...container.querySelectorAll<HTMLInputElement>('input[aria-label="Test terminal"]')];
    const [first] = terminals();
    first!.value = "first pane's command";
    send({ type: "split", orientation: "horizontal", pane: local("b") });
    const second = terminals()[1]!;
    second.value = "second pane's command";
    send({ type: "split", paneId: "a", orientation: "vertical", pane: local("c") });
    expect(terminals()[0]).toBe(first);
    expect(terminals()[2]).toBe(second);

    send({ type: "open", tabId: "other", pane: newPane({ kind: "home" }, "home") });
    expect(container.querySelector("#tabpanel-work")?.hasAttribute("hidden")).toBe(true);
    send({ type: "activate", id: "work" });
    send({ type: "closePane", paneId: "c" });

    expect(terminals()).toEqual([first, second]);
    expect(terminals().map((input) => input.value)).toEqual(["first pane's command", "second pane's command"]);
  });

  it("maximizes the focused Terminal and restores its siblings with their input and proportions intact", () => {
    const { container, send } = renderWorkspace();
    send({ type: "split", orientation: "horizontal", pane: local("b") });
    send({ type: "resizeSplit", tabId: "work", path: [], after: 0, fraction: 0.75 });
    const first = container.querySelector<HTMLElement>("#pane-a")!;
    const second = container.querySelector<HTMLElement>("#pane-b")!;
    const input = first.querySelector("input")!;
    input.value = "unfinished command";

    send({ type: "toggleMaximizePane" });
    expect(first.hidden).toBe(true);
    expect(first.querySelector("input")).toBe(input);
    expect(second.hidden).toBe(false);
    expect(second.style.left).toBe("0%");
    expect(second.style.width).toBe("100%");
    expect(second.style.height).toBe("100%");
    expect(container.querySelector('[role="separator"]')).toBeNull();

    send({ type: "toggleMaximizePane" });
    expect(first.hidden).toBe(false);
    expect(first.querySelector("input")).toBe(input);
    expect(input.value).toBe("unfinished command");
    expect(second.style.left).toBe("75%");
    expect(second.style.width).toBe("25%");
    expect(container.querySelector('[role="separator"]')?.getAttribute("aria-valuenow")).toBe("75");
  });

  it("numbers the shown tab's panes in layout order while asked to", () => {
    const { container, send, showPaneNumbers } = renderWorkspace();
    const numbers = () => Object.fromEntries([...container.querySelectorAll<HTMLElement>("[data-pane-number]")]
      .map((label) => [label.closest("[id^=pane-]")!.id, label.textContent]));
    showPaneNumbers(true);
    // One pane: nothing to choose from.
    expect(numbers()).toEqual({});

    // ┌───┬───┐
    // │ a │   │  b was split off first, c later off a: layout order reads a, c, b.
    // ├───┤ b │
    // │ c │   │
    // └───┴───┘
    send({ type: "split", orientation: "horizontal", pane: local("b") });
    send({ type: "split", paneId: "a", orientation: "vertical", pane: local("c") });
    expect(numbers()).toEqual({ "pane-a": "1", "pane-c": "2", "pane-b": "3" });
    send({ type: "focusPaneNumber", index: 2 });
    expect(container.querySelector("#pane-b [data-pane-focus]")).not.toBeNull();

    send({ type: "toggleMaximizePane" });
    expect(numbers()).toEqual({});
    send({ type: "toggleMaximizePane" });
    send({ type: "open", tabId: "other", pane: local("d") });
    expect(numbers()).toEqual({});
    send({ type: "activate", id: "work" });
    showPaneNumbers(false);
    expect(numbers()).toEqual({});
  });

  it("moves the same Terminal surfaces to each other's positions when swapping panes", () => {
    const { container, send } = renderWorkspace();
    send({ type: "split", orientation: "horizontal", pane: local("b") });
    const first = container.querySelector("#pane-a input");
    const second = container.querySelector("#pane-b input");

    send({ type: "swapPane", direction: "left" });

    expect(container.querySelector("#pane-a input")).toBe(first);
    expect(container.querySelector("#pane-b input")).toBe(second);
    expect(container.querySelector<HTMLElement>("#pane-a")?.style.left).toBe("50%");
    expect(container.querySelector<HTMLElement>("#pane-b")?.style.left).toBe("0%");
  });

  it("keeps a pane's Terminal when it is dragged beside another pane", () => {
    const { container, send } = renderWorkspace();
    send({ type: "split", orientation: "horizontal", pane: local("b") });
    send({ type: "split", orientation: "horizontal", pane: local("c") });
    const input = container.querySelector<HTMLInputElement>("#pane-c input")!;
    input.value = "unfinished command";

    send({ type: "movePane", paneId: "c", targetPaneId: "a", zone: "up" });

    expect(container.querySelector("#pane-c input")).toBe(input);
    expect(input.value).toBe("unfinished command");
    expect(container.querySelector<HTMLElement>("#pane-c")?.style.height).toBe("50%");
    expect(container.querySelector<HTMLElement>("#pane-a")?.style.top).toBe("50%");
  });

  it("keeps a tab's Terminals and their Connections when the tab is dropped onto another tab's pane", async () => {
    const host: Host = {
      id: "drop-host", name: "Drop Host", address: "example.com", port: 22, user: "deploy",
      auth: { type: "password" }, jumpHost: null, groupId: null, forwards: [],
    };
    const { container, send } = renderWorkspace();
    send({ type: "open", tabId: "remote", pane: newPane({ kind: "remote-terminal", host }, "r") });
    send({ type: "split", orientation: "vertical", pane: local("rl") });
    await act(async () => {});
    const input = container.querySelector<HTMLInputElement>("#pane-rl input")!;
    input.value = "unfinished command";
    const terminals = new Set(testTerminals);
    vi.mocked(invoke).mockClear();

    send({ type: "activate", id: "work" });
    send({ type: "moveTabToPane", tabId: "remote", targetPaneId: "a", side: "right" });
    await act(async () => {});

    expect(container.querySelector("#tabpanel-remote")).toBeNull();
    const panel = container.querySelector<HTMLElement>("#tabpanel-work")!;
    expect(panel.querySelector("#pane-rl input")).toBe(input);
    expect(input.value).toBe("unfinished command");
    expect(panel.querySelector("#pane-r")).not.toBeNull();
    // The remote pane's xterm is the same object: nothing unmounted or opened anew.
    expect(testTerminals.size).toBe(terminals.size);
    expect([...testTerminals].every((terminal) => terminals.has(terminal))).toBe(true);
    const calls = vi.mocked(invoke).mock.calls.map(([command]) => command);
    expect(calls).not.toContain("remote_terminal_open");
    expect(calls).not.toContain("terminal_close");
  });

  it("changes the proportion of a nested split while dragging and keeps it after release", () => {
    const { container, send } = renderWorkspace();
    send({ type: "split", orientation: "horizontal", pane: local("b") });
    send({ type: "split", orientation: "vertical", pane: local("c") });
    const divider = container.querySelector<HTMLElement>('[role="separator"][aria-orientation="horizontal"]')!;
    vi.spyOn(divider.parentElement!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 600));
    divider.setPointerCapture = vi.fn();
    const pointer = (type: string, clientY: number) => act(() => {
      divider.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, isPrimary: true, pointerId: 1, clientY }));
    });

    pointer("pointerdown", 300);
    pointer("pointermove", 450);
    expect(divider.getAttribute("aria-valuenow")).toBe("75");
    pointer("pointerup", 450);
    send({ type: "focusPane", paneId: "b" });

    expect(divider.getAttribute("aria-valuenow")).toBe("75");
    expect(container.querySelector('[role="separator"][aria-orientation="vertical"]')?.getAttribute("aria-valuenow")).toBe("50");
  });
});

describe("tab status", () => {
  const host: Host = {
    id: "status-host", name: "Build server", address: "example.com", port: 22, user: "deploy",
    auth: { type: "password" }, jumpHost: null, groupId: null, forwards: [],
  };
  const flush = () => act(async () => {
    await Promise.all([...testTerminals].map((terminal) => new Promise<void>((resolve) => terminal.write("", resolve))));
  });

  it.each([
    ["horizontal tabs", { tabOrientation: "horizontal", verticalTabsCompact: false }],
    ["vertical tabs", { tabOrientation: "vertical", verticalTabsCompact: false }],
    ["icon-only vertical tabs", { tabOrientation: "vertical", verticalTabsCompact: true }],
  ] as const)("shows a command running, its progress, and its failure in %s until the tab is seen", async (_, layout) => {
    setSetting(workspaceSetting, { ...getSetting(workspaceSetting), ...layout });
    const { send } = renderWorkspace(newPane({ kind: "remote-terminal", host }, "build"));
    await act(async () => {});
    const { onEvent } = vi.mocked(invoke).mock.calls.find(([command]) => command === "remote_terminal_open")![1] as {
      onEvent: { onmessage(message: unknown): void };
    };
    const emit = async (message: unknown) => {
      act(() => onEvent.onmessage(message));
      await flush();
    };
    const shell = (event: unknown) => emit({ shellIntegration: event });
    send({ type: "open", tabId: "other", pane: local("other") });
    const tab = document.getElementById("tab-work")!;
    const status = () => tab.querySelector("[data-tab-status]")?.getAttribute("data-tab-status");

    await shell({ type: "availability", status: "available" });
    await shell({ type: "promptStart", promptId: 1 });
    expect(status()).toBeUndefined();
    await shell({ type: "commandStart", commandLine: "make", trusted: true });
    expect(status()).toBe("running");
    expect(tab.getAttribute("aria-label")).toContain("Command running");

    await emit([...new TextEncoder().encode("\x1b]9;4;1;40\x07")]);
    expect(tab.querySelector("[data-progress]")?.getAttribute("data-progress")).toBe("40");
    expect(tab.getAttribute("aria-label")).toContain("Progress 40%");

    await shell({ type: "commandEnd", exitCode: 2 });
    expect(status()).toBe("failed");
    expect(tab.getAttribute("aria-label")).toContain("Command failed, exit code 2");
    expect(tab.getAttribute("aria-label")).not.toContain("Unread Terminal output");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      send({ type: "activate", id: "work" });
      act(() => vi.advanceTimersByTime(statusClearDelay - 1));
      expect(status()).toBe("failed");
      act(() => vi.advanceTimersByTime(1));
      expect(status()).toBe("progress");
    } finally {
      vi.useRealTimers();
    }
    await emit([...new TextEncoder().encode("\x1b]9;4;0\x07")]);
    expect(status()).toBeUndefined();
  });

  it("titles the tab from its template as the directory and running command change", async () => {
    const { send } = renderWorkspace(newPane({ kind: "remote-terminal", host }, "build"), "{dir} — {command}");
    await act(async () => {});
    const { onEvent } = vi.mocked(invoke).mock.calls.find(([command]) => command === "remote_terminal_open")![1] as {
      onEvent: { onmessage(message: unknown): void };
    };
    const emit = async (message: unknown) => {
      act(() => onEvent.onmessage(message));
      await flush();
    };
    const shell = (event: unknown) => emit({ shellIntegration: event });
    send({ type: "open", tabId: "other", pane: local("other") });
    const tab = document.getElementById("tab-work")!;
    const title = () => tab.getAttribute("aria-label")?.split(" (")[0];

    expect(title()).toBe("Build server");
    await shell({ type: "availability", status: "available" });
    await emit({ cwd: "/srv/app" });
    await shell({ type: "promptStart", promptId: 1 });
    expect(title()).toBe("app");
    await shell({ type: "commandStart", commandLine: "make test", trusted: true });
    expect(title()).toBe("app — make test");
    await shell({ type: "commandEnd", exitCode: 0 });
    expect(title()).toBe("app");
  });
});
