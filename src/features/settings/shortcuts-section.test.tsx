import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startI18n } from "@/i18n";
import { startSettings } from "@/lib/storage";
import { leaderTimeout } from "@/features/workspace/shortcuts";
import { ShortcutCaptureContext, useWorkspaceShortcuts } from "@/features/workspace/use-workspace-shortcuts";
import { ShortcutsSection } from "./shortcuts-section";

let root: Root;
let container: HTMLDivElement;
let save: ReturnType<typeof vi.fn<(section: string, value: unknown) => Promise<void>>>;

function Recorder({ children }: { children: ReactNode }) {
  const capture = useWorkspaceShortcuts("mac", () => undefined);
  return <ShortcutCaptureContext.Provider value={capture}>{children}</ShortcutCaptureContext.Provider>;
}

beforeEach(async () => {
  startI18n();
  save = vi.fn<(section: string, value: unknown) => Promise<void>>().mockResolvedValue(undefined);
  await startSettings({ load: async () => ({}), save });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  act(() => root.render(<Recorder><ShortcutsSection /></Recorder>));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function record(action: string) {
  const button = container.querySelector<HTMLButtonElement>(`button[aria-label="Edit shortcut for ${action}"]`)!;
  act(() => button.click());
  const press = (key: string, code: string, init: KeyboardEventInit = {}) => act(() => {
    button.dispatchEvent(new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true, ...init }));
  });
  return { button, press };
}

describe("recording a two-stroke shortcut", () => {
  const leader = { code: "KeyJ", key: "j", mods: ["meta"] };

  it("takes a second key pressed after the first chord", () => {
    const { button, press } = record("New Local terminal");
    press("j", "KeyJ", { metaKey: true });
    expect(button.textContent).toBe("⌘J … Press a second key, or Esc to keep it alone.");
    press("Shift", "ShiftLeft", { shiftKey: true });
    press("t", "KeyT");
    expect(save).toHaveBeenLastCalledWith("shortcuts", { newTab: { ...leader, then: { code: "KeyT", key: "t", mods: [] } } });
    expect(button.textContent).toBe("⌘J T");
  });

  it("keeps the first chord alone after the wait or on Esc", () => {
    const { button, press } = record("New Local terminal");
    press("j", "KeyJ", { metaKey: true });
    act(() => vi.advanceTimersByTime(leaderTimeout));
    expect(save).toHaveBeenLastCalledWith("shortcuts", { newTab: leader });
    expect(button.textContent).toBe("⌘J");

    act(() => button.click());
    press("y", "KeyY", { metaKey: true });
    press("Escape", "Escape");
    expect(save).toHaveBeenLastCalledWith("shortcuts", { newTab: { code: "KeyY", key: "y", mods: ["meta"] } });
  });

  it("reports a prefix conflict with another action's chord", () => {
    const { press } = record("New Local terminal");
    // ⌘K opens the command palette.
    press("k", "KeyK", { metaKey: true });
    press("t", "KeyT");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Toggle command palette");
    expect(save).not.toHaveBeenCalled();
  });

  it("records a Terminal's own shortcut with one chord", () => {
    const { press } = record("Find in Terminal");
    press("j", "KeyJ", { metaKey: true });
    expect(save).toHaveBeenLastCalledWith("shortcuts", { find: leader });
  });
});
