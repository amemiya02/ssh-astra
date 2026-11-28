import type { SplitOrientation } from "@/features/workspace/tabs";

/**
 * A tmux window's layout: a pane (`%<pane>` in tmux) of `cols` by `rows` cells, or panes side by
 * side (`horizontal`, tmux's `{…}`) or stacked (`vertical`, tmux's `[…]`).
 */
export type TmuxLayout =
  | { type: "pane"; pane: number; cols: number; rows: number }
  | { type: "split"; orientation: SplitOrientation; cols: number; rows: number; children: TmuxLayout[] };

/**
 * Reads tmux's layout description (`#{window_layout}`, `%layout-change`): a checksum, then cells
 * `<cols>x<rows>,<x>,<y>` followed by `,<pane>` for a pane, or `{…}` / `[…]` around its
 * comma-separated cells. `undefined` when it is not one.
 */
export function parseTmuxLayout(description: string): TmuxLayout | undefined {
  const match = /^[0-9a-f]{4},/i.exec(description);
  if (!match) return undefined;
  let at = match[0].length;
  const number = () => {
    const digits = /^\d+/.exec(description.slice(at));
    if (!digits) throw new SyntaxError(description);
    at += digits[0].length;
    return Number(digits[0]);
  };
  const expect = (char: string) => {
    if (description[at] !== char) throw new SyntaxError(description);
    at++;
  };
  const cell = (): TmuxLayout => {
    const cols = number();
    expect("x");
    const rows = number();
    expect(",");
    number();
    expect(",");
    number();
    const open = description[at];
    if (open === ",") {
      at++;
      return { type: "pane", pane: number(), cols, rows };
    }
    if (open !== "{" && open !== "[") throw new SyntaxError(description);
    at++;
    const close = open === "{" ? "}" : "]";
    const children = [cell()];
    while (description[at] === ",") {
      at++;
      children.push(cell());
    }
    expect(close);
    return { type: "split", orientation: open === "{" ? "horizontal" : "vertical", cols, rows, children };
  };
  try {
    const layout = cell();
    return at === description.length ? layout : undefined;
  } catch {
    return undefined;
  }
}

/** The panes of a layout, in tmux's order. */
export function tmuxLayoutPanes(layout: TmuxLayout): Extract<TmuxLayout, { type: "pane" }>[] {
  return layout.type === "pane" ? [layout] : layout.children.flatMap(tmuxLayoutPanes);
}
