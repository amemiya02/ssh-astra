import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { paneNumberHoldDelay } from "./pane-number-hold";
import { leaderTimeout, repeatTimeout, type Platform, type WorkspaceCommand } from "./shortcuts";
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

function Shortcuts({ run, onPaneNumbers, platform = "mac", onSequence }: {
  run(command: WorkspaceCommand): void;
  onPaneNumbers(shown: boolean): void;
  platform?: Platform;
  onSequence?(leader: string | null): void;
}) {
  useWorkspaceShortcuts(platform, run, undefined, { canShow: () => true, onChange: onPaneNumbers }, onSequence);
  return null;
}

/** A Terminal's input as xterm has it, recording what reaches it. */
function renderTerminal(platform: Platform = "mac") {
  container = document.createElement("div");
  container.innerHTML = '<div class="xterm"><textarea class="xterm-helper-textarea"></textarea></div>';
  document.body.append(container);
  const shell: string[] = [];
  const textarea = container.querySelector("textarea")!;
  textarea.addEventListener("keydown", (event) => shell.push(event.key));
  const run = vi.fn<(command: WorkspaceCommand) => void>();
  const shown: boolean[] = [];
  const waiting: (string | null)[] = [];
  root = createRoot(container.appendChild(document.createElement("div")));
  act(() => root!.render(
    <Shortcuts run={run} platform={platform} onPaneNumbers={(value) => shown.push(value)} onSequence={(leader) => waiting.push(leader)} />,
  ));
  const press = (type: "keydown" | "keyup", key: string, code: string, init: KeyboardEventInit = {}) => act(() => {
    textarea.dispatchEvent(new KeyboardEvent(type, { key, code, bubbles: true, cancelable: true, ...init }));
  });
  return { press, shell, run, shown, waiting };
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

describe("useWorkspaceShortcuts: two-stroke shortcuts in a Terminal", () => {
  // Resizing panes on Windows and Linux: Ctrl+Shift+S, then an arrow.
  const leader = { ctrlKey: true, shiftKey: true };
  const resizeLeft = { type: "resizePane", direction: "left" };

  it("keeps the leader and the second key from the shell, showing the wait in between", () => {
    const { press, shell, run, waiting } = renderTerminal("other");
    press("keydown", "S", "KeyS", leader);
    expect(waiting).toEqual(["Ctrl+Shift+S"]);
    expect(run).not.toHaveBeenCalled();
    press("keydown", "ArrowLeft", "ArrowLeft");
    expect(run).toHaveBeenCalledWith(resizeLeft);
    expect(shell).toEqual([]);
  });

  it("swallows an unknown second key and Esc, running nothing", () => {
    const { press, shell, run, waiting } = renderTerminal("other");
    press("keydown", "S", "KeyS", leader);
    press("keydown", "x", "KeyX");
    expect(waiting).toEqual(["Ctrl+Shift+S", null]);
    press("keydown", "S", "KeyS", leader);
    press("keydown", "Escape", "Escape");
    expect(waiting).toEqual(["Ctrl+Shift+S", null, "Ctrl+Shift+S", null]);
    expect(run).not.toHaveBeenCalled();
    expect(shell).toEqual([]);
    // Over: the next key is the shell's again.
    press("keydown", "x", "KeyX");
    expect(shell).toEqual(["x"]);
  });

  it("gives up waiting after the timeout, and the next key reaches the shell", () => {
    const { press, shell, run, waiting } = renderTerminal("other");
    press("keydown", "S", "KeyS", leader);
    act(() => vi.advanceTimersByTime(leaderTimeout - 1));
    expect(waiting).toEqual(["Ctrl+Shift+S"]);
    act(() => vi.advanceTimersByTime(1));
    expect(waiting).toEqual(["Ctrl+Shift+S", null]);
    press("keydown", "ArrowLeft", "ArrowLeft");
    expect(run).not.toHaveBeenCalled();
    expect(shell).toEqual(["ArrowLeft"]);
  });

  it("keeps resizing with further arrows for a moment, then gives the arrows back", () => {
    const { press, shell, run, waiting } = renderTerminal("other");
    press("keydown", "S", "KeyS", leader);
    press("keydown", "ArrowLeft", "ArrowLeft");
    press("keydown", "ArrowLeft", "ArrowLeft", { repeat: true });
    act(() => vi.advanceTimersByTime(repeatTimeout - 1));
    press("keydown", "ArrowUp", "ArrowUp");
    expect(run.mock.calls).toEqual([[resizeLeft], [resizeLeft], [{ type: "resizePane", direction: "up" }]]);
    expect(waiting).toEqual(["Ctrl+Shift+S"]);
    act(() => vi.advanceTimersByTime(repeatTimeout));
    expect(waiting).toEqual(["Ctrl+Shift+S", null]);
    press("keydown", "ArrowUp", "ArrowUp");
    expect(run).toHaveBeenCalledTimes(3);
    expect(shell).toEqual(["ArrowUp"]);
  });

  it("ends the wait on input method composition and leaves the key to the input method", () => {
    const { press, shell, run, waiting } = renderTerminal("other");
    press("keydown", "S", "KeyS", leader);
    press("keydown", "Process", "KeyA", { keyCode: 229 });
    expect(waiting).toEqual(["Ctrl+Shift+S", null]);
    expect(run).not.toHaveBeenCalled();
    expect(shell).toEqual(["Process"]);
  });

  it("ends the wait when the window loses focus", () => {
    const { press, waiting } = renderTerminal("other");
    press("keydown", "S", "KeyS", leader);
    act(() => window.dispatchEvent(new Event("blur")));
    expect(waiting).toEqual(["Ctrl+Shift+S", null]);
  });
});
