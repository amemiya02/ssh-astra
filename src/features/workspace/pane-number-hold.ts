import { holdsExactly, isModifierKey, type KeyChord, type Modifier } from "./shortcuts";

/** How long the pane number modifiers are held before the numbers show. */
export const paneNumberHoldDelay = 400;

/** The parts of a `KeyboardEvent` the hold reads. */
export type HoldKeyEvent = KeyChord & Pick<KeyboardEvent, "keyCode" | "isComposing" | "repeat">;

export interface PaneNumberHold {
  /**
   * Every window keydown, before shortcuts match. `true`: the numbers were showing, so the key
   * must reach nothing but a shortcut (a pane number); they hide either way.
   */
  keyDown(event: HoldKeyEvent): boolean;
  keyUp(event: HoldKeyEvent): void;
  /** Hides the numbers and stops waiting (the window lost focus, a shortcut is being recorded). */
  cancel(): void;
}

/** The input method is processing the key (the same test as the Terminal's `inputMethod` key rule). */
function inputMethodKey(event: HoldKeyEvent): boolean {
  return event.isComposing || event.keyCode === 229 || event.key === "Process";
}

/**
 * Holding exactly `modifiers()` (pane 1's shortcut's) for `paneNumberHoldDelay` with nothing
 * else pressed shows the pane numbers; letting go of one, any other key, or composition hides them.
 */
export function createPaneNumberHold({ modifiers, canShow, onChange, delay = paneNumberHoldDelay }: {
  modifiers(): readonly Modifier[] | undefined;
  /** The active tab shows more than one pane. */
  canShow(): boolean;
  onChange(shown: boolean): void;
  delay?: number;
}): PaneNumberHold {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let shown = false;

  function cancel() {
    clearTimeout(timer);
    timer = undefined;
    if (!shown) return;
    shown = false;
    onChange(false);
  }

  function held(event: HoldKeyEvent): boolean {
    const mods = modifiers();
    return mods !== undefined && holdsExactly(event, mods);
  }

  return {
    keyDown(event) {
      const claimed = shown && !inputMethodKey(event) && !isModifierKey(event);
      if (inputMethodKey(event) || !isModifierKey(event) || !held(event)) {
        cancel();
        return claimed;
      }
      if (timer === undefined && !shown && canShow()) {
        timer = setTimeout(() => {
          timer = undefined;
          if (!canShow()) return;
          shown = true;
          onChange(true);
        }, delay);
      }
      return false;
    },
    keyUp(event) {
      if (!held(event)) cancel();
    },
    cancel,
  };
}
