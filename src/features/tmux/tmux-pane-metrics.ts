import type { Terminal as XTerm } from "@xterm/xterm";
import type { TmuxPaneMetrics } from "./tmux-view";

interface Core {
  _renderService?: { dimensions: { css: { cell: { width: number; height: number } } } };
}

/** xterm's own scrollbar width when none is set (what its fit addon leaves for it). */
const DEFAULT_SCROLLBAR = 14;

/**
 * A tmux pane's cell size and what its pane spends besides cells, measured the way xterm's fit
 * addon measures (its container less padding and scrollbar), against the pane's whole frame.
 * `undefined` until the screen has been drawn in a shown pane.
 */
export function measureTmuxPane(xterm: XTerm): TmuxPaneMetrics | undefined {
  const cell = (xterm as unknown as { _core: Core })._core._renderService?.dimensions.css.cell;
  const element = xterm.element;
  const container = element?.parentElement;
  const frame = element?.closest<HTMLElement>("[data-pane-content]");
  if (!cell?.width || !cell.height || !element || !container || !frame || frame.clientWidth === 0) return undefined;
  const style = getComputedStyle(element);
  const containerStyle = getComputedStyle(container);
  const px = (value: string) => parseInt(value, 10) || 0;
  const scrollbar = xterm.options.scrollback === 0 ? 0 : xterm.options.overviewRuler?.width || DEFAULT_SCROLLBAR;
  const width = Math.max(0, px(containerStyle.width)) - px(style.paddingLeft) - px(style.paddingRight) - scrollbar;
  const height = px(containerStyle.height) - px(style.paddingTop) - px(style.paddingBottom);
  return {
    cellWidth: cell.width,
    cellHeight: cell.height,
    chromeWidth: Math.max(0, frame.clientWidth - width),
    chromeHeight: Math.max(0, frame.clientHeight - height),
  };
}
