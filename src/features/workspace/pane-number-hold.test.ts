import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPaneNumberHold, paneNumberHoldDelay, type HoldKeyEvent } from "./pane-number-hold";
import type { Modifier } from "./shortcuts";

const key = (key: string, code: string, held: Partial<HoldKeyEvent> = {}): HoldKeyEvent => ({
  key, code, keyCode: 0, isComposing: false, repeat: false,
  metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...held,
});
// macOS defaults: hold Ctrl+Cmd.
const ctrlDown = key("Control", "ControlLeft", { ctrlKey: true });
const metaDown = key("Meta", "MetaLeft", { ctrlKey: true, metaKey: true });
const metaUp = key("Meta", "MetaLeft", { ctrlKey: true });
const digit = (n: number, held: Partial<HoldKeyEvent> = { ctrlKey: true, metaKey: true }) => key(String(n), `Digit${n}`, held);

describe("pane number hold", () => {
  let shown: boolean[];
  let canShow: boolean;
  let modifiers: Modifier[] | undefined;
  const hold = () => createPaneNumberHold({
    modifiers: () => modifiers,
    canShow: () => canShow,
    onChange: (value) => shown.push(value),
  });

  beforeEach(() => {
    vi.useFakeTimers();
    shown = [];
    canShow = true;
    modifiers = ["ctrl", "meta"];
  });
  afterEach(() => vi.useRealTimers());

  it("shows the numbers once the modifiers are held a moment, and hides them when one is let go", () => {
    const numbers = hold();
    numbers.keyDown(ctrlDown);
    numbers.keyDown(metaDown);
    vi.advanceTimersByTime(paneNumberHoldDelay - 1);
    expect(shown).toEqual([]);
    // Held modifiers repeat: that must not restart the wait.
    numbers.keyDown({ ...metaDown, repeat: true });
    vi.advanceTimersByTime(1);
    expect(shown).toEqual([true]);
    numbers.keyUp(metaUp);
    expect(shown).toEqual([true, false]);
  });

  it("shows nothing for a quick chord: released, or another key pressed, before the moment passes", () => {
    const numbers = hold();
    numbers.keyDown(metaDown);
    numbers.keyUp(metaUp);
    vi.advanceTimersByTime(paneNumberHoldDelay);
    numbers.keyDown(metaDown);
    // A shortcut pressed straight away goes on to the shortcut table untouched.
    expect(numbers.keyDown(digit(2))).toBe(false);
    vi.advanceTimersByTime(paneNumberHoldDelay);
    expect(shown).toEqual([]);
  });

  it("while the numbers show, claims the next key, so nothing reaches a shell, and hides them", () => {
    const numbers = hold();
    numbers.keyDown(metaDown);
    vi.advanceTimersByTime(paneNumberHoldDelay);
    expect(numbers.keyDown(key("x", "KeyX", { ctrlKey: true, metaKey: true }))).toBe(true);
    expect(shown).toEqual([true, false]);
    // The numbers are gone: the next key is the shell's again.
    expect(numbers.keyDown(digit(1))).toBe(false);
  });

  it("ignores other modifier sets: one more held, or fewer", () => {
    const numbers = hold();
    numbers.keyDown(ctrlDown);
    numbers.keyDown(key("Shift", "ShiftLeft", { ctrlKey: true, metaKey: true, shiftKey: true }));
    vi.advanceTimersByTime(paneNumberHoldDelay);
    numbers.keyDown(metaDown);
    numbers.keyDown(key("Shift", "ShiftLeft", { ctrlKey: true, metaKey: true, shiftKey: true }));
    vi.advanceTimersByTime(paneNumberHoldDelay);
    expect(shown).toEqual([]);
  });

  it("never starts during input method composition, and lets the input method's keys through", () => {
    const numbers = hold();
    numbers.keyDown({ ...metaDown, isComposing: true });
    vi.advanceTimersByTime(paneNumberHoldDelay);
    expect(shown).toEqual([]);

    numbers.keyDown(metaDown);
    // Chromium marks a key the input method takes as 229 / "Process".
    expect(numbers.keyDown(key("Process", "KeyN", { keyCode: 229, ctrlKey: true, metaKey: true }))).toBe(false);
    vi.advanceTimersByTime(paneNumberHoldDelay);
    expect(shown).toEqual([]);

    numbers.keyDown(metaDown);
    vi.advanceTimersByTime(paneNumberHoldDelay);
    expect(numbers.keyDown(key("n", "KeyN", { isComposing: true, ctrlKey: true, metaKey: true }))).toBe(false);
    expect(shown).toEqual([true, false]);
  });

  it("stays hidden where there is nothing to choose from, or no shortcut to choose with", () => {
    canShow = false;
    const numbers = hold();
    numbers.keyDown(metaDown);
    vi.advanceTimersByTime(paneNumberHoldDelay);
    canShow = true;
    modifiers = undefined;
    numbers.keyUp(metaUp);
    numbers.keyDown(metaDown);
    vi.advanceTimersByTime(paneNumberHoldDelay);
    expect(shown).toEqual([]);
  });

  it("hides on cancel (the window lost focus)", () => {
    const numbers = hold();
    numbers.keyDown(metaDown);
    vi.advanceTimersByTime(paneNumberHoldDelay);
    numbers.cancel();
    numbers.cancel();
    expect(shown).toEqual([true, false]);
  });
});
