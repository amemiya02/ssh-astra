import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { paneNumberHoldDelay } from "./pane-number-hold";
import type { WorkspaceCommand } from "./shortcuts";
import { useWorkspaceShortcuts } from "./use-workspace-shortcuts";

let root: Root | undefined;
let container: HTMLDivElement | undefined;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  vi.useRealTimers();
});

function Shortcuts({ run, onPaneNumbers }: { run(command: WorkspaceCommand): void; onPaneNumbers(shown: boolean): void }) {
  useWorkspaceShortcuts("mac", run, undefined, { canShow: () => true, onChange: onPaneNumbers });
  return null;
}

/** A Terminal's input as xterm has it, recording what reaches it. */
function renderTerminal() {
  container = document.createElement("div");
  container.innerHTML = '<div class="xterm"><textarea class="xterm-helper-textarea"></textarea></div>';
  document.body.append(container);
  const shell: string[] = [];
  const textarea = container.querySelector("textarea")!;
  textarea.addEventListener("keydown", (event) => shell.push(event.key));
  const run = vi.fn<(command: WorkspaceCommand) => void>();
  const shown: boolean[] = [];
  root = createRoot(container.appendChild(document.createElement("div")));
  act(() => root!.render(<Shortcuts run={run} onPaneNumbers={(value) => shown.push(value)} />));
  const press = (type: "keydown" | "keyup", key: string, code: string, init: KeyboardEventInit = {}) => act(() => {
    textarea.dispatchEvent(new KeyboardEvent(type, { key, code, bubbles: true, cancelable: true, ...init }));
  });
  return { press, shell, run, shown };
}

describe("useWorkspaceShortcuts: pane numbers", () => {
  const held = { ctrlKey: true, metaKey: true };

  it("shows the numbers while Ctrl+Cmd is held in a Terminal, goes to a pane by its digit, and hides on release", () => {
    const { press, shell, run, shown } = renderTerminal();
    press("keydown", "Control", "ControlLeft", { ctrlKey: true });
    press("keydown", "Meta", "MetaLeft", held);
    act(() => vi.advanceTimersByTime(paneNumberHoldDelay));
    expect(shown).toEqual([true]);

    press("keydown", "2", "Digit2", held);
    expect(run).toHaveBeenCalledWith({ type: "focusPaneNumber", index: 1 });
    expect(shown).toEqual([true, false]);
    press("keyup", "Meta", "MetaLeft", { ctrlKey: true });
    expect(shell).toEqual(["Control", "Meta"]);
  });

  it("lets no other key reach the shell while the numbers show", () => {
    const { press, shell, run, shown } = renderTerminal();
    press("keydown", "Meta", "MetaLeft", held);
    act(() => vi.advanceTimersByTime(paneNumberHoldDelay));
    press("keydown", "x", "KeyX", held);
    expect(shell).toEqual(["Meta"]);
    expect(run).not.toHaveBeenCalled();
    expect(shown).toEqual([true, false]);
  });

  it("leaves keys during input method composition to the input method", () => {
    const { press, shell, shown } = renderTerminal();
    press("keydown", "Meta", "MetaLeft", { ...held, isComposing: true });
    act(() => vi.advanceTimersByTime(paneNumberHoldDelay));
    press("keydown", "n", "KeyN", { ...held, isComposing: true });
    expect(shown).toEqual([]);
    expect(shell).toEqual(["Meta", "n"]);
  });

  it("hides the numbers when the window loses focus", () => {
    const { press, shown } = renderTerminal();
    press("keydown", "Meta", "MetaLeft", held);
    act(() => vi.advanceTimersByTime(paneNumberHoldDelay));
    act(() => window.dispatchEvent(new Event("blur")));
    expect(shown).toEqual([true, false]);
  });
});

describe("useWorkspaceShortcuts: F2", () => {
  /** Renders `html` beside the shortcuts and presses F2 on the element `selector` finds. */
  function pressF2(html: string, selector: string) {
    container = document.createElement("div");
    container.innerHTML = html;
    document.body.append(container);
    const run = vi.fn<(command: WorkspaceCommand) => void>();
    root = createRoot(container.appendChild(document.createElement("div")));
    act(() => root!.render(<Shortcuts run={run} onPaneNumbers={() => undefined} />));
    const target = container.querySelector(selector)!;
    const reached: string[] = [];
    target.addEventListener("keydown", (event) => {
      reached.push((event as KeyboardEvent).key);
      if (target.hasAttribute("data-renames")) event.preventDefault();
    });
    act(() => {
      target.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", code: "F2", bubbles: true, cancelable: true }));
    });
    return { run, reached };
  }

  it("renames the tab when the focused element leaves the key alone", () => {
    const { run, reached } = pressF2('<button id="tab" role="tab">Tab</button>', "#tab");
    expect(run).toHaveBeenCalledWith({ type: "renameTab" });
    expect(reached).toEqual(["F2"]);
  });

  it("leaves F2 to a File panel or Host list row that renames its selection", () => {
    const { run, reached } = pressF2('<div id="row" tabindex="0" data-renames></div>', "#row");
    expect(run).not.toHaveBeenCalled();
    expect(reached).toEqual(["F2"]);
  });

  it("leaves F2 to the shell in a Terminal", () => {
    const { run, reached } = pressF2('<div class="xterm"><textarea class="xterm-helper-textarea"></textarea></div>', "textarea");
    expect(run).not.toHaveBeenCalled();
    expect(reached).toEqual(["F2"]);
  });

  it("does nothing in a text field or a dialog", () => {
    expect(pressF2('<input id="field">', "#field").run).not.toHaveBeenCalled();
    act(() => root?.unmount());
    container?.remove();
    expect(pressF2('<div role="dialog"><button id="ok">OK</button></div>', "#ok").run).not.toHaveBeenCalled();
  });
});
