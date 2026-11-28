import { describe, expect, it } from "vitest";
import { paneDropZone, paneInDirection } from "./pane-layout";
import type { Pane, PaneLayout } from "./tabs";

const leaf = (id: string): PaneLayout => ({ type: "pane", pane: { id, kind: "local-terminal" } satisfies Pane });
const row = (...children: [PaneLayout, number][]): PaneLayout =>
  ({ type: "split", orientation: "horizontal", children: children.map(([layout, ratio]) => ({ layout, ratio })) });
const column = (...children: [PaneLayout, number][]): PaneLayout =>
  ({ type: "split", orientation: "vertical", children: children.map(([layout, ratio]) => ({ layout, ratio })) });

const target = (...args: Parameters<typeof paneInDirection>) => paneInDirection(...args)?.id;

describe("paneInDirection", () => {
  it("finds nothing in a single pane or for a pane that is not in the layout", () => {
    expect(target(leaf("a"), "a", "right")).toBeUndefined();
    expect(target(row([leaf("a"), 0.5], [leaf("b"), 0.5]), "missing", "right")).toBeUndefined();
  });

  it("moves between two panes side by side and stops at the tab's edges", () => {
    const layout = row([leaf("a"), 0.5], [leaf("b"), 0.5]);
    expect(target(layout, "a", "right")).toBe("b");
    expect(target(layout, "b", "left")).toBe("a");
    expect(target(layout, "a", "left")).toBeUndefined();
    expect(target(layout, "b", "right")).toBeUndefined();
    expect(target(layout, "a", "up")).toBeUndefined();
    expect(target(layout, "a", "down")).toBeUndefined();
  });

  // ┌───┬───┐
  // │   │ b │  b takes the top quarter of the right column.
  // │ a ├───┤
  // │   │ c │
  // └───┴───┘
  const nested = row([leaf("a"), 0.5], [column([leaf("b"), 0.25], [leaf("c"), 0.75]), 0.5]);

  it.each([
    ["a", "right", "c"],
    ["a", "up", undefined],
    ["a", "down", undefined],
    ["b", "left", "a"],
    ["b", "down", "c"],
    ["b", "up", undefined],
    ["b", "right", undefined],
    ["c", "left", "a"],
    ["c", "up", "b"],
    ["c", "down", undefined],
  ] as const)("in a nested split goes from %s %s to %s", (from, direction, to) => {
    expect(target(nested, from, direction)).toBe(to);
  });

  // ┌──┬──┬──┐
  // │a │b │c │
  // ├──┴┬─┴──┤
  // │ d │ e  │
  // └───┴────┘
  const grid = column(
    [row([leaf("a"), 1 / 3], [leaf("b"), 1 / 3], [leaf("c"), 1 / 3]), 0.5],
    [row([leaf("d"), 0.5], [leaf("e"), 0.5]), 0.5],
  );

  it.each([
    ["a", "down", "d"],
    ["b", "down", "d"],
    ["c", "down", "e"],
    ["d", "up", "a"],
    ["e", "up", "c"],
    ["a", "right", "b"],
    ["b", "right", "c"],
    ["c", "left", "b"],
    ["d", "right", "e"],
    ["e", "left", "d"],
  ] as const)("across rows of different widths goes from %s %s to %s", (from, direction, to) => {
    expect(target(grid, from, direction)).toBe(to);
  });

  it("prefers the pane straight across from the focused pane's middle over the one sharing more edge", () => {
    // A narrow pane sits right above the middle of a full-width one.
    const layout = column(
      [row([leaf("a"), 0.45], [leaf("b"), 0.1], [leaf("c"), 0.45]), 0.5],
      [leaf("d"), 0.5],
    );
    expect(target(layout, "d", "up")).toBe("b");
  });

  it("breaks an even tie with the pane focused most recently, then with layout order", () => {
    // ┌───┬───┐
    // │   │ b │  a's middle lies exactly on the edge between b and c.
    // │ a ├───┤
    // │   │ c │
    // └───┴───┘
    const even = row([leaf("a"), 0.5], [column([leaf("b"), 0.5], [leaf("c"), 0.5]), 0.5]);
    expect(target(even, "a", "right")).toBe("b");
    expect(target(even, "a", "right", ["c", "b"])).toBe("c");
    expect(target(even, "a", "right", ["b", "c"])).toBe("b");
    expect(target(even, "a", "right", ["x"])).toBe("b");
  });

  it("does not let a recent pane win over a nearer one", () => {
    expect(target(nested, "a", "right", ["b"])).toBe("c");
  });

  it("finds neighbours whose edges meet only after a few floating-point steps", () => {
    const thirds = row([leaf("a"), 0.1], [leaf("b"), 0.2], [leaf("c"), 0.7]);
    expect(target(thirds, "c", "left")).toBe("b");
    expect(target(thirds, "a", "right")).toBe("b");
  });
});

describe("paneDropZone", () => {
  const rect = { left: 100, top: 50, width: 400, height: 200 };

  it.each([
    { x: 110, y: 150, zone: "left" },
    { x: 490, y: 150, zone: "right" },
    { x: 300, y: 55, zone: "up" },
    { x: 300, y: 245, zone: "down" },
    { x: 300, y: 150, zone: "center" },
    // Nearest edge, measured as a share of the pane's size.
    { x: 150, y: 70, zone: "up" },
    { x: 120, y: 90, zone: "left" },
  ] as const)("is $zone at ($x, $y)", ({ x, y, zone }) => {
    expect(paneDropZone(rect, { x, y })).toBe(zone);
  });

  it("gives the nearest edge in the middle when the middle is not a drop zone", () => {
    expect(paneDropZone(rect, { x: 290, y: 150 }, false)).toBe("left");
    expect(paneDropZone(rect, { x: 300, y: 160 }, false)).toBe("down");
  });
});
