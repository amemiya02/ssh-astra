import type { IDisposable, Terminal } from "@xterm/xterm";

/**
 * Whether a Terminal is pinned to the bottom of its screen history, so new
 * output scrolls it along. Only the user changes it: scrolling (the wheel, the
 * scrollbar, Shift+PageUp, dragging a selection past the edge) pins the
 * Terminal when it ends at the bottom and unpins it anywhere else, typing or
 * pasting into it pins it (xterm scrolls to the bottom for input), and so does
 * `toBottom`, the "Back to bottom" button.
 *
 * Anything else that moves the view (command jumps, the Command outline, the
 * pinned command line, folding, find, restoring a moved tab) leaves the state
 * alone: a move away from the bottom stops the output pulling the view along
 * until the user is back at the bottom, and a move onto the bottom does not pin
 * an unpinned Terminal. The end of a synchronized output block (`CSI ? 2026 l`,
 * a full-screen program's redraw) brings a pinned Terminal back to the bottom.
 *
 * xterm keeps one flag of its own for this and changes it on every scroll, so
 * this file sets that flag after each one. It depends on xterm's internal
 * buffer service (the version is pinned in package.json).
 */
export interface ScrollPin {
  /** Whether new output scrolls the view to the bottom (while it is at the bottom). */
  readonly pinned: boolean;
  /** For the button: whether the view is off the bottom of the normal screen, and output arrived meanwhile. */
  view(): ScrollPinView;
  onChange(listener: () => void): IDisposable;
  /** Pins the Terminal and shows the bottom: the "Back to bottom" button. */
  toBottom(): void;
  /**
   * Holds the view where it is whatever output arrives, even at the bottom (browse
   * mode), until the returned release. The pin itself is left alone.
   */
  freeze(): () => void;
  dispose(): void;
}

export interface ScrollPinView {
  away: boolean;
  newOutput: boolean;
}

interface BufferService {
  isUserScrolling: boolean;
  scrollLines(lines: number, suppressScrollEvent?: boolean): void;
}

interface Core {
  _bufferService: BufferService;
  coreService: { onUserInput(listener: () => void): IDisposable };
}

const core = (xterm: Terminal) => (xterm as unknown as { _core: Core })._core;

/** The public methods features and addons scroll with; none of them is the user scrolling. */
const scrollMethods = ["scrollLines", "scrollPages", "scrollToTop", "scrollToBottom", "scrollToLine"] as const;

export function attachScrollPin(xterm: Terminal): ScrollPin {
  const { _bufferService: service, coreService } = core(xterm);
  let pinned = true;
  let newOutput = false;
  let view: ScrollPinView = { away: false, newOutput: false };
  const listeners = new Set<() => void>();
  /** Above zero while a feature (not the user) scrolls. */
  let programmatic = 0;
  /** Above zero while the view is held still (`freeze`). */
  let frozen = 0;

  const atBottom = () => {
    const buffer = xterm.buffer.active;
    return buffer.type !== "normal" || buffer.viewportY >= buffer.baseY;
  };

  const sync = () => {
    const bottom = atBottom();
    service.isUserScrolling = frozen > 0 || !(pinned && bottom);
    if (bottom) newOutput = false;
    const away = !bottom;
    if (away === view.away && newOutput === view.newOutput) return;
    view = { away, newOutput };
    listeners.forEach((listener) => listener());
  };

  const scrollLines = service.scrollLines;
  service.scrollLines = function (this: BufferService, lines, suppressScrollEvent) {
    scrollLines.call(this, lines, suppressScrollEvent);
    if (programmatic === 0 && xterm.buffer.active.type === "normal") pinned = atBottom();
    sync();
  };

  const restore = scrollMethods.map((name) => {
    const original = xterm[name] as (...args: unknown[]) => void;
    (xterm as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
      programmatic++;
      try {
        original.apply(xterm, args);
      } finally {
        programmatic--;
      }
    };
    return () => Reflect.deleteProperty(xterm, name);
  });

  const pin = () => {
    pinned = true;
    sync();
  };

  /** A synchronized output block (a full-screen redraw) ended in the write being parsed. */
  let redrawn = false;

  const subscriptions = [
    xterm.onScroll(sync),
    xterm.buffer.onBufferChange(sync),
    xterm.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
      if (params.includes(2026) && xterm.modes.synchronizedOutputMode) redrawn = true;
      return false;
    }),
    xterm.onWriteParsed(() => {
      // The view may have moved while the screen was not drawn; a pinned Terminal shows the bottom.
      if (redrawn && pinned && frozen === 0 && xterm.buffer.active.type === "normal") xterm.scrollToBottom();
      redrawn = false;
      if (!atBottom()) newOutput = true;
      sync();
    }),
    // xterm scrolls to the bottom for typed or pasted input, through the user's own scroll.
    coreService.onUserInput(pin),
  ];

  return {
    get pinned() {
      return pinned;
    },
    view: () => view,
    onChange(listener) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    toBottom() {
      xterm.scrollToBottom();
      pin();
    },
    freeze() {
      frozen++;
      sync();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        frozen--;
        sync();
      };
    },
    dispose() {
      subscriptions.forEach((subscription) => subscription.dispose());
      restore.forEach((undo) => undo());
      Reflect.deleteProperty(service, "scrollLines");
      listeners.clear();
    },
  };
}
