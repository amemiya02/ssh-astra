import type { IDisposable, Terminal } from "@xterm/xterm";

/**
 * Mouse reporting: once a program turns it on (`CSI ? 1000 h` and the like), xterm sends it clicks
 * and, for every mode but X10, the wheel. Holding Shift keeps the mouse with the app instead, on
 * every platform: a click or drag selects, a right-click does what the `rightClick` setting says
 * (`XtermView`), and the wheel scrolls the screen history as the user's own scroll (`scroll-pin.ts`).
 *
 * In a full-screen program that does not report the mouse (a pager such as `less`, `man`), the wheel
 * with Alt (Option) held sends one Up or Down arrow key per line scrolled, so it pages line by line.
 * Without Alt, xterm sends a single arrow key per wheel step there.
 *
 * xterm itself forces selection with Shift only outside macOS (Option there), so this changes its
 * selection service's test, and scrolls through its buffer service: both are internal (the version
 * is pinned in package.json).
 */
export interface MouseReporting extends IDisposable {
  /** Whether the program gets this mouse event rather than the app. */
  reportsTo(event: MouseEvent): boolean;
}

interface Core {
  _selectionService?: { shouldForceSelection(event: MouseEvent): boolean };
  _bufferService: { scrollLines(lines: number): void };
  _renderService?: { dimensions: { css: { cell: { height: number } } } };
}

const core = (xterm: Terminal) => (xterm as unknown as { _core: Core })._core;

/** `container` holds the Terminal's element; its capture listener runs before xterm's wheel handling. */
export function attachMouseReporting(xterm: Terminal, container: HTMLElement): MouseReporting {
  const internals = core(xterm);
  const selection = internals._selectionService;
  const shouldForceSelection = selection?.shouldForceSelection;
  if (selection && shouldForceSelection) {
    selection.shouldForceSelection = (event) => event.shiftKey || shouldForceSelection.call(selection, event);
  }
  const reporting = () => xterm.modes.mouseTrackingMode !== "none";
  /** Wheel distance short of a whole line, kept for the next event. */
  let remainder = 0;
  /** Whole lines in this event, plus what earlier ones left over. */
  const wholeLines = (delta: number, deltaMode: number) => {
    const lineHeight = internals._renderService?.dimensions.css.cell.height || 16;
    remainder += deltaMode === WheelEvent.DOM_DELTA_LINE ? delta
      : deltaMode === WheelEvent.DOM_DELTA_PAGE ? delta * xterm.rows
      : delta / lineHeight;
    const whole = Math.trunc(remainder);
    remainder -= whole;
    return whole;
  };

  const onWheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.metaKey) return;
    if (event.altKey && !event.shiftKey) {
      if (reporting() || xterm.buffer.active.type !== "alternate" || event.deltaY === 0) return;
      event.preventDefault();
      event.stopPropagation();
      const lines = wholeLines(event.deltaY, event.deltaMode);
      if (lines === 0) return;
      const arrow = `\x1b${xterm.modes.applicationCursorKeysMode ? "O" : "["}${lines < 0 ? "A" : "B"}`;
      xterm.input(arrow.repeat(Math.abs(lines)), true);
      return;
    }
    // X10 reports presses only, so xterm scrolls by itself.
    if (!event.shiftKey || !reporting() || xterm.modes.mouseTrackingMode === "x10") return;
    event.preventDefault();
    event.stopPropagation();
    // A mouse wheel with Shift held scrolls sideways on macOS.
    const lines = wholeLines(event.deltaY !== 0 ? event.deltaY : event.deltaX, event.deltaMode);
    if (lines !== 0) internals._bufferService.scrollLines(lines);
  };
  container.addEventListener("wheel", onWheel, { capture: true, passive: false });

  return {
    reportsTo: (event) => reporting() && !event.shiftKey,
    dispose() {
      container.removeEventListener("wheel", onWheel, true);
      if (selection && shouldForceSelection) selection.shouldForceSelection = shouldForceSelection;
    },
  };
}
