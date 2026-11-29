import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { startI18n } from "@/i18n";
import { connectionHealths } from "@/features/connect/connection-health";
import { TabStrip, type TabDragOut } from "./TabStrip";
import { WorkspaceDragContext } from "./WorkspaceDragContext";
import { createTabActivity } from "./tab-activity";
import { parseTmuxLayout } from "@/features/tmux/tmux-layout";
import { emptyTabs, newPane, tabsReducer, tmuxTabId, type TabMenuAction, type TabsState } from "./tabs";

let root: Root | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

const activity = createTabActivity();

/** A tab strip with the App's part: the tab state and which tab is being renamed. */
function render(initial: TabsState, renaming: string | null = null) {
  const actions: TabMenuAction[] = [];
  const draggedOut: [string, TabDragOut][] = [];
  let startRenaming: (id: string | null) => void = () => undefined;
  function Strip() {
    const [state, setState] = useState(initial);
    const [renamingId, setRenamingId] = useState(renaming);
    startRenaming = setRenamingId;
    return (
      <TooltipProvider>
        <WorkspaceDragContext>
          <TabStrip
            activity={activity}
            tabs={state.tabs}
            hosts={[]}
            activeId={state.activeId}
            platform="mac"
            titleSource="shell"
            renamingId={renamingId}
            onRenamingChange={setRenamingId}
            onActivate={() => {}}
            onTabAction={(action) => {
              actions.push(action);
              setState((current) => tabsReducer(current, action));
            }}
            onMove={() => {}}
            onNewLocalTerminal={() => {}}
            onNewLocalShell={() => {}}
            onSplit={() => {}}
            onDragOut={(id, drop) => draggedOut.push([id, drop])}
          />
        </WorkspaceDragContext>
      </TooltipProvider>
    );
  }
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  act(() => root!.render(<Strip />));
  const field = () => container.querySelector<HTMLInputElement>('input[aria-label="Tab title"]');
  const tab = (id: string) => document.getElementById(`tab-${id}`)!;
  const type = (text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), text);
    field()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const press = (key: string) => act(() => {
    field()!.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true }));
  });
  return { actions, draggedOut, field, tab, type, press, rename: (id: string | null) => act(() => startRenaming(id)) };
}

const twoTabs = tabsReducer(
  tabsReducer(emptyTabs, { type: "open", tabId: "one", pane: newPane({ kind: "local-terminal" }, "pane-one") }),
  { type: "open", tabId: "two", pane: newPane({ kind: "settings" }, "pane-two") },
);

describe("TabStrip: renaming in place", () => {
  it("edits the title on the tab, selected, and saves it with Enter", () => {
    const { actions, field, tab, type, press, rename } = render(twoTabs);
    expect(field()).toBeNull();
    rename("one");
    const input = field()!;
    expect(input.closest('[data-tab="one"]')).not.toBeNull();
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("Local terminal");
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, "Local terminal".length]);

    type("Build");
    press("Enter");
    expect(actions).toEqual([{ type: "renameTab", id: "one", title: "Build" }]);
    expect(field()).toBeNull();
    expect(tab("one").getAttribute("aria-label")).toBe("Build");
    expect(document.activeElement).toBe(tab("one"));
  });

  it("keeps the title with Esc", () => {
    const { actions, field, tab, type, press, rename } = render(twoTabs);
    rename("two");
    type("Something else");
    press("Escape");
    expect(actions).toEqual([]);
    expect(field()).toBeNull();
    expect(tab("two").getAttribute("aria-label")).toBe("Settings");
    expect(document.activeElement).toBe(tab("two"));
  });

  it("saves when focus leaves the field, and changes nothing when the title stays as shown", () => {
    const { actions, field, type, rename } = render(twoTabs);
    rename("one");
    act(() => field()!.blur());
    expect(actions).toEqual([]);
    expect(field()).toBeNull();

    rename("one");
    type("Logs");
    act(() => field()!.blur());
    expect(actions).toEqual([{ type: "renameTab", id: "one", title: "Logs" }]);
  });

  it("goes back to the automatic name when the title is cleared", () => {
    const named = tabsReducer(twoTabs, { type: "renameTab", id: "one", title: "Build" });
    const { actions, tab, type, press, rename } = render(named);
    rename("one");
    type("  ");
    press("Enter");
    expect(actions).toEqual([{ type: "renameTab", id: "one", title: "  " }]);
    expect(tab("one").getAttribute("aria-label")).toBe("Local terminal");
  });

  it("starts from the tab menu, with no dialog", async () => {
    const { field, rename } = render(twoTabs);
    rename(null);
    const tab = document.getElementById("tab-two")!;
    await act(async () => tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent === "Rename tab")!;
    await act(async () => item.click());
    // The menu lets focus go on the next task.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(field()?.closest('[data-tab="two"]')).not.toBeNull();
    expect(document.activeElement).toBe(field());
  });
});

describe("TabStrip: dragging a tab out of the Window", () => {
  const pointer = (target: EventTarget, type: string, clientX: number, clientY: number) => act(() => {
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 1, clientX, clientY }));
  });
  const drag = (element: HTMLElement, to: { x: number; y: number }) => {
    pointer(element, "pointerdown", 40, 12);
    pointer(document, "pointermove", 50, 12);
    pointer(document, "pointermove", to.x, to.y);
    pointer(document, "pointerup", to.x, to.y);
  };

  it("hands over a tab released outside the Window, with where it was grabbed", () => {
    const { draggedOut, tab } = render(twoTabs);
    drag(tab("one").closest<HTMLElement>("[data-tab]")!, { x: window.innerWidth + 200, y: 30 });
    expect(draggedOut).toEqual([["one", { x: window.innerWidth + 200, y: 30, grabX: 40, grabY: 12 }]]);
  });

  it("keeps a tab released inside the Window", () => {
    const { draggedOut, tab } = render(twoTabs);
    drag(tab("one").closest<HTMLElement>("[data-tab]")!, { x: 300, y: 300 });
    expect(draggedOut).toEqual([]);
  });
});

describe("TabStrip: tmux view", () => {
  it("groups a tmux view's window tabs, named by tmux, closed by asking tmux", () => {
    const tmuxHost = { id: "web", name: "web", address: "10.0.0.5", port: 22, user: "deploy", auth: { type: "password" as const }, jumpHost: null, groupId: null, forwards: [] };
    let state = tabsReducer(twoTabs, { type: "open", tabId: "gw", pane: { ...newPane({ kind: "remote-terminal", host: tmuxHost }, "g"), status: "connected" } });
    state = tabsReducer(state, { type: "tmuxView", paneId: "g", active: true });
    state = tabsReducer(state, { type: "tmuxWindows", paneId: "g", current: 1, windows: [
      { id: 1, name: "vim", layout: parseTmuxLayout("b25d,80x24,0,0,1")! },
      { id: 2, name: "logs", layout: parseTmuxLayout("b25d,80x24,0,0,2")! },
    ] });
    const { tab, actions } = render(state);

    const vim = tab(tmuxTabId("g", 1));
    const group = vim.closest("[data-tmux-group]")!;
    expect([...group.querySelectorAll('[role="tab"]')].map((tab) => tab.getAttribute("aria-label"))).toEqual([
      "vim (tmux window)", "logs (tmux window)",
    ]);
    expect(tab("gw").closest("[data-tmux-group]")).toBeNull();
    expect(group.querySelector('button[aria-label="Close logs"]')).not.toBeNull();
    act(() => {
      tab(tmuxTabId("g", 2)).dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }));
    });
    // The close goes to tmux (`tmuxRequestFor`); the tab goes once tmux closes the window.
    expect(actions).toEqual([{ type: "close", id: tmuxTabId("g", 2) }]);
    expect(tab(tmuxTabId("g", 2))).toBeTruthy();
  });
});

describe("TabStrip: Connection health", () => {
  const host = { id: "web", name: "web", address: "10.0.0.5", port: 22, user: "deploy", auth: { type: "password" as const }, jumpHost: null, groupId: null, forwards: [] };
  const connected = tabsReducer(twoTabs, { type: "open", tabId: "web-tab", pane: { ...newPane({ kind: "remote-terminal", host }, "web-pane"), status: "connected" } });
  afterEach(() => connectionHealths.clear("web-pane"));

  it("names and colours a connected tab's slow or unresponsive Connection", () => {
    const { tab } = render(connected);
    const dot = () => tab("web-tab").querySelector("[data-status]")!;
    expect(tab("web-tab").getAttribute("aria-label")).toBe("web (Connected)");
    expect(dot().className).toContain("bg-success");

    act(() => connectionHealths.report("web-pane", "web", "slow"));
    expect(tab("web-tab").getAttribute("aria-label")).toBe("web (Connected, Slow connection)");
    expect(dot().className).toContain("bg-warning");

    act(() => connectionHealths.report("web-pane", "web", "unresponsive"));
    expect(tab("web-tab").getAttribute("aria-label")).toBe("web (Connected, Not responding)");
    expect(dot().className).toContain("bg-destructive");
  });
});
