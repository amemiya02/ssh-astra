import { createContext, useCallback, useEffect, useMemo, useRef } from "react";
import { getResolvedShortcuts } from "./shortcut-settings";
import { createPaneNumberHold } from "./pane-number-hold";
import { matchShortcut, matchUnclaimedShortcut, paneNumberModifiers, type KeyFocus, type Platform, type WorkspaceCommand } from "./shortcuts";

type Capture = (event: KeyboardEvent) => void;

export const ShortcutCaptureContext = createContext<{
  platform: Platform;
  registerCapture(target: EventTarget, handler: Capture): () => void;
} | null>(null);

/** Whether a key press is headed for a Terminal (xterm's hidden textarea lives inside `.xterm`). */
function keyFocus(target: EventTarget | null): KeyFocus {
  return target instanceof Element && target.closest(".xterm") ? "terminal" : "app";
}

/** A text field or an open dialog keeps a key it left unhandled: it is not the window's to take. */
function keepsKeys(target: EventTarget | null): boolean {
  return target instanceof Element && (
    target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])") !== null ||
    target.closest("[role='dialog'], [role='alertdialog'], [role='menu']") !== null
  );
}

export interface PaneNumbers {
  /** The numbers would have something to choose from (the active tab shows more than one pane). */
  canShow(): boolean;
  onChange(shown: boolean): void;
}

/**
 * Dispatches window shortcuts and gives the Settings recorder first use of the same key presses.
 * Holding the pane number shortcuts' modifiers shows the pane numbers (`pane-number-hold.ts`);
 * while they show, a key that is no shortcut reaches nothing. Bindings marked `unclaimed` (F2,
 * Rename tab) are matched after the focused element had the key, only if it left it unhandled.
 */
export function useWorkspaceShortcuts(
  platform: Platform,
  run: (command: WorkspaceCommand) => void,
  onKeyGesture?: (event: KeyboardEvent) => void,
  paneNumbers?: PaneNumbers,
) {
  const runRef = useRef(run);
  const paneNumbersRef = useRef(paneNumbers);
  const capture = useRef<{ target: EventTarget; handler: Capture } | null>(null);
  const registerCapture = useCallback((target: EventTarget, handler: Capture) => {
    const recording = { target, handler };
    capture.current = recording;
    return () => {
      if (capture.current === recording) capture.current = null;
    };
  }, []);
  useEffect(() => {
    runRef.current = run;
    paneNumbersRef.current = paneNumbers;
  });

  useEffect(() => {
    const hold = createPaneNumberHold({
      modifiers: () => paneNumberModifiers(getResolvedShortcuts(platform)),
      canShow: () => paneNumbersRef.current?.canShow() ?? false,
      onChange: (shown) => paneNumbersRef.current?.onChange(shown),
    });
    const onKeyDown = (event: KeyboardEvent) => {
      onKeyGesture?.(event);
      const claimed = hold.keyDown(event);
      if (event.isComposing) return;
      const recording = capture.current;
      if (recording && recording.target === event.target) {
        hold.cancel();
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) recording.handler(event);
        return;
      }
      const command = matchShortcut(event, getResolvedShortcuts(platform), keyFocus(event.target));
      if (!command && !claimed) return;
      event.preventDefault();
      event.stopPropagation();
      if (command) runRef.current(command);
    };
    const onUnclaimedKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || keepsKeys(event.target)) return;
      const command = matchUnclaimedShortcut(event, getResolvedShortcuts(platform), keyFocus(event.target));
      if (!command) return;
      event.preventDefault();
      runRef.current(command);
    };
    const onKeyUp = (event: KeyboardEvent) => hold.keyUp(event);
    const onBlur = () => hold.cancel();
    window.addEventListener("keydown", onKeyDown, { capture: true });
    window.addEventListener("keydown", onUnclaimedKeyDown);
    window.addEventListener("keyup", onKeyUp, { capture: true });
    window.addEventListener("blur", onBlur);
    return () => {
      hold.cancel();
      window.removeEventListener("keydown", onKeyDown, { capture: true });
      window.removeEventListener("keydown", onUnclaimedKeyDown);
      window.removeEventListener("keyup", onKeyUp, { capture: true });
      window.removeEventListener("blur", onBlur);
    };
  }, [platform, onKeyGesture]);

  return useMemo(() => ({ platform, registerCapture }), [platform, registerCapture]);
}
