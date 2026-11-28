import type { IDisposable, Terminal } from "@xterm/xterm";

/**
 * Mouse reporting: once a program turns it on (`CSI ? 1000 h` and the like), xterm sends it clicks
 * and, for every mode but X10, the wheel. Holding Shift keeps the mouse with the app instead, on
 * every platform: a click or drag selects, a right-click does what the `rightClick` setting says
 * (`XtermView`), and the wheel scrolls the screen history as the user's own scroll (`scroll-pin.ts`).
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

  const onWheel = (event: WheelEvent) => {
    // X10 reports presses only, so xterm scrolls by itself.
    if (!event.shiftKey || event.ctrlKey || event.metaKey || !reporting() || xterm.modes.mouseTrackingMode === "x10") return;
    event.preventDefault();
    event.stopPropagation();
    // A mouse wheel with Shift held scrolls sideways on macOS.
    const delta = event.deltaY !== 0 ? event.deltaY : event.deltaX;
    const lineHeight = internals._renderService?.dimensions.css.cell.height || 16;
    const lines = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? delta
      : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? delta * xterm.rows
      : delta / lineHeight;
    remainder += lines;
    const whole = Math.trunc(remainder);
    remainder -= whole;
    if (whole !== 0) internals._bufferService.scrollLines(whole);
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
