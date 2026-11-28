import { describe, expect, it } from "vitest";
import { parseTmuxLayout } from "./tmux-layout";

describe("parseTmuxLayout", () => {
  it("reads one pane", () => {
    expect(parseTmuxLayout("b25d,80x24,0,0,2")).toEqual({ type: "pane", pane: 2, cols: 80, rows: 24 });
  });

  it("reads nested splits side by side and stacked", () => {
    // tmux's own description of: %1 left; %2 above %3 on the right.
    expect(parseTmuxLayout("6b9f,80x24,0,0{40x24,0,0,1,39x24,41,0[39x12,41,0,2,39x11,41,13,3]}")).toEqual({
      type: "split",
      orientation: "horizontal",
      cols: 80,
      rows: 24,
      children: [
        { type: "pane", pane: 1, cols: 40, rows: 24 },
        {
          type: "split",
          orientation: "vertical",
          cols: 39,
          rows: 24,
          children: [
            { type: "pane", pane: 2, cols: 39, rows: 12 },
            { type: "pane", pane: 3, cols: 39, rows: 11 },
          ],
        },
      ],
    });
  });

  it("refuses what is not a layout", () => {
    for (const text of ["", "80x24,0,0,1", "b25d,80x24,0,0", "b25d,80x24,0,0{40x24,0,0,1", "b25d,80x24,0,0,1 extra"]) {
      expect(parseTmuxLayout(text)).toBeUndefined();
    }
  });
});
