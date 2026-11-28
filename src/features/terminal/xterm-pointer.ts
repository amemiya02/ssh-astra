import type { IDisposable } from "@xterm/xterm";

/** Keys that only change another key; pressing one alone is not typing. */
const modifierKeys = new Set(["Shift", "Control", "Alt", "AltGraph", "Meta", "OS", "Super", "Hyper", "Fn", "FnLock", "CapsLock", "NumLock", "ScrollLock"]);

/** Whether a key is typing into the Terminal: not a modifier alone, nor a Cmd (or Windows key) chord, which the app owns. */
export function typesIntoTerminal(event: KeyboardEvent): boolean {
  return !event.metaKey && !modifierKeys.has(event.key);
}

export interface PointerHiding extends IDisposable {
  /** A key went down in the Terminal. */
  keydown(event: KeyboardEvent): void;
}

/**
 * Hides the mouse pointer over `container` once a key is typed (`hidePointerWhileTyping`), until the
 * mouse really moves: browsers also send a move when the content scrolls under a still pointer, so a
 * move to the same screen position keeps it hidden. Hidden means `data-pointer-hidden` (index.css).
 */
export function attachPointerHiding(container: HTMLElement, enabled: () => boolean): PointerHiding {
  let at: { x: number; y: number } | undefined;
  const hidden = () => container.hasAttribute("data-pointer-hidden");
  const onMove = (event: MouseEvent) => {
    const moved = !at || at.x !== event.screenX || at.y !== event.screenY;
    at = { x: event.screenX, y: event.screenY };
    if (moved && hidden()) container.removeAttribute("data-pointer-hidden");
  };
  container.addEventListener("mousemove", onMove);
  return {
    keydown(event) {
      if (!hidden() && enabled() && typesIntoTerminal(event)) container.setAttribute("data-pointer-hidden", "");
    },
    dispose() {
      container.removeEventListener("mousemove", onMove);
      container.removeAttribute("data-pointer-hidden");
    },
  };
}
