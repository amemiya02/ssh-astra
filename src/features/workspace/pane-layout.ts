import type { Pane, PaneLayout, SplitOrientation } from "./tabs";

export interface SplitDivider {
  /** Child indices from the root to the split. */
  path: readonly number[];
  /** The divider sits just after this child. */
  after: number;
}

export interface SplitResize extends SplitDivider {
  /** The first of the two adjacent children gets this fraction of their combined space. */
  fraction: number;
}

export function resizePaneLayout(layout: PaneLayout, { path, after, fraction }: SplitResize): PaneLayout {
  if (layout.type !== "split" || !(fraction > 0 && fraction < 1)) return layout;

  const [index, ...rest] = path;
  if (index !== undefined) {
    const child = layout.children[index];
    if (!child) return layout;
    const next = resizePaneLayout(child.layout, { path: rest, after, fraction });
    if (next === child.layout) return layout;
    return { ...layout, children: layout.children.map((child, at) => at === index ? { ...child, layout: next } : child) };
  }

  const before = layout.children[after];
  const next = layout.children[after + 1];
  if (!before || !next) return layout;
  const combined = before.ratio + next.ratio;
  const ratio = combined * fraction;
  if (!Number.isFinite(combined) || !Number.isFinite(ratio) || ratio <= 0 || ratio >= combined || ratio === before.ratio) {
    return layout;
  }
  const children = [...layout.children];
  children[after] = { ...before, ratio };
  children[after + 1] = { ...next, ratio: combined - ratio };
  return { ...layout, children };
}

/** How far one keyboard resize moves a divider, as a fraction of the tab. */
export const paneResizeStep = 0.05;
/** A keyboard resize stops before a pane is narrower than this fraction of the tab (or 40% of the pair). */
const minPaneShare = 0.1;

/**
 * Moves a divider beside `paneId` by `step` of the tab in `direction`: the one on that side of
 * the pane (its nearest ancestor split with a sibling there), else the one on the other side, so
 * the pane grows or shrinks. It stops where a pane would get smaller than `minPaneShare` of the
 * tab, never pushing back a divider already past that. Unchanged when no divider runs that way.
 */
export function resizePaneInDirection(
  layout: PaneLayout,
  paneId: string,
  direction: PaneDirection,
  step = paneResizeStep,
): PaneLayout {
  const orientation: SplitOrientation = direction === "left" || direction === "right" ? "horizontal" : "vertical";
  const forward = direction === "right" || direction === "down";
  // The splits running that way from the pane outwards, each with the pane's child index and its size in the tab.
  const splits: { path: number[]; index: number; count: number; size: number; ratios: number[] }[] = [];
  function find(node: PaneLayout, path: number[], width: number, height: number): boolean {
    if (node.type === "pane") return node.pane.id === paneId;
    const horizontal = node.orientation === "horizontal";
    return node.children.some((child, index) => {
      const found = find(child.layout, [...path, index], horizontal ? width * child.ratio : width, horizontal ? height : height * child.ratio);
      if (found && node.orientation === orientation) {
        splits.push({ path, index, count: node.children.length, size: horizontal ? width : height, ratios: node.children.map((c) => c.ratio) });
      }
      return found;
    });
  }
  find(layout, [], 1, 1);

  const onSide = (split: (typeof splits)[number], ahead: boolean) => ahead ? split.index < split.count - 1 : split.index > 0;
  const near = splits.find((split) => onSide(split, forward));
  const far = near ? undefined : splits.find((split) => onSide(split, !forward));
  const split = near ?? far;
  if (!split) return layout;
  const after = near ? (forward ? split.index : split.index - 1) : (forward ? split.index - 1 : split.index);
  const combined = split.ratios[after]! + split.ratios[after + 1]!;
  const span = split.size * combined;
  const fraction = split.ratios[after]! / combined;
  const min = Math.min(minPaneShare / span, 0.4);
  const wanted = fraction + (forward ? step : -step) / span;
  const next = Math.max(Math.min(min, fraction), Math.min(wanted, Math.max(1 - min, fraction)));
  if (Math.abs(next - fraction) < 1e-9) return layout;
  return resizePaneLayout(layout, { path: split.path, after, fraction: next });
}

/** Coordinates are fractions of the whole tab. */
export interface PaneBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PositionedDivider extends SplitDivider {
  id: string;
  orientation: SplitOrientation;
  bounds: PaneBounds;
  /** The two adjacent children together span this fraction of the tab on the split axis. */
  span: number;
  fraction: number;
  paneIds: string[];
}

/** A flat projection keeps each live Terminal under the same React and DOM parent. */
export function positionPanes(layout: PaneLayout) {
  const panes: { pane: Pane; bounds: PaneBounds }[] = [];
  const dividers: PositionedDivider[] = [];

  function place(node: PaneLayout, bounds: PaneBounds, path: number[]): string[] {
    if (node.type === "pane") {
      panes.push({ pane: node.pane, bounds });
      return [node.pane.id];
    }

    const horizontal = node.orientation === "horizontal";
    const size = horizontal ? bounds.width : bounds.height;
    let offset = 0;
    const placed = node.children.map((child, index) => {
      const childBounds = horizontal
        ? { ...bounds, left: bounds.left + size * offset, width: size * child.ratio }
        : { ...bounds, top: bounds.top + size * offset, height: size * child.ratio };
      offset += child.ratio;
      return { paneIds: place(child.layout, childBounds, [...path, index]), childBounds, ratio: child.ratio };
    });

    for (let after = 0; after < placed.length - 1; after++) {
      const before = placed[after]!;
      const next = placed[after + 1]!;
      const combined = before.ratio + next.ratio;
      dividers.push({
        id: JSON.stringify([before.paneIds, next.paneIds]),
        path,
        after,
        orientation: node.orientation,
        bounds: horizontal
          ? { ...bounds, left: next.childBounds.left, width: 0 }
          : { ...bounds, top: next.childBounds.top, height: 0 },
        span: size * combined,
        fraction: before.ratio / combined,
        paneIds: before.paneIds,
      });
    }
    return placed.flatMap((child) => child.paneIds);
  }

  place(layout, { left: 0, top: 0, width: 1, height: 1 }, []);
  return { panes, dividers };
}

export type PaneDirection = "left" | "right" | "up" | "down";

export const paneDirections = ["left", "right", "up", "down"] as const satisfies readonly PaneDirection[];

// Nested proportions can place the same edge a few floating-point steps apart.
const tolerance = 8 * Number.EPSILON;

/**
 * The pane next to `paneId` in `direction`: of the panes across the edge on that side, the one
 * nearest the focused pane's middle (the one straight across, when there is one); an even tie
 * goes to the pane earliest in `recent` (most recently focused first), then to the one sharing
 * more edge, then to the first in layout order. `undefined` at the tab's edge.
 */
export function paneInDirection(
  layout: PaneLayout,
  paneId: string,
  direction: PaneDirection,
  recent: readonly string[] = [],
): Pane | undefined {
  if (layout.type === "pane") return undefined;
  const { panes } = positionPanes(layout);
  const focused = panes.find((entry) => entry.pane.id === paneId);
  if (!focused) return undefined;

  const horizontal = direction === "left" || direction === "right";
  const across = (bounds: PaneBounds) => horizontal
    ? { start: bounds.top, end: bounds.top + bounds.height }
    : { start: bounds.left, end: bounds.left + bounds.width };
  const edge = (bounds: PaneBounds, side: PaneDirection) => {
    switch (side) {
      case "left": return bounds.left;
      case "right": return bounds.left + bounds.width;
      case "up": return bounds.top;
      case "down": return bounds.top + bounds.height;
    }
  };
  const opposite = ({ left: "right", right: "left", up: "down", down: "up" } as const)[direction];
  const span = across(focused.bounds);
  const middle = (span.start + span.end) / 2;
  const line = edge(focused.bounds, direction);
  const rank = (id: string) => {
    const at = recent.indexOf(id);
    return at === -1 ? Infinity : at;
  };

  let best: { pane: Pane; distance: number; rank: number; overlap: number } | undefined;
  for (const { pane, bounds } of panes) {
    if (pane.id === paneId || Math.abs(edge(bounds, opposite) - line) > tolerance) continue;
    const other = across(bounds);
    const overlap = Math.min(span.end, other.end) - Math.max(span.start, other.start);
    if (overlap <= tolerance) continue;
    const candidate = { pane, distance: Math.max(0, other.start - middle, middle - other.end), rank: rank(pane.id), overlap };
    if (!best || closer(candidate, best)) best = candidate;
  }
  return best?.pane;
}

function closer(
  candidate: { distance: number; rank: number; overlap: number },
  best: { distance: number; rank: number; overlap: number },
): boolean {
  if (Math.abs(candidate.distance - best.distance) > tolerance) return candidate.distance < best.distance;
  if (candidate.rank !== best.rank) return candidate.rank < best.rank;
  return candidate.overlap > best.overlap + tolerance;
}

/**
 * Which of a pane's five drop zones `point` is in: the middle half on both axes is `center`
 * (only when `center` is allowed), anywhere else the nearest edge as a share of the pane's size.
 * Ties go left, right, up, down in that order.
 */
export function paneDropZone(
  rect: { left: number; top: number; width: number; height: number },
  point: { x: number; y: number },
  center = true,
): PaneDirection | "center" {
  const x = rect.width > 0 ? (point.x - rect.left) / rect.width : 0.5;
  const y = rect.height > 0 ? (point.y - rect.top) / rect.height : 0.5;
  if (center && Math.abs(x - 0.5) < 0.25 && Math.abs(y - 0.5) < 0.25) return "center";
  const distances: [PaneDirection, number][] = [["left", x], ["right", 1 - x], ["up", y], ["down", 1 - y]];
  return distances.reduce((best, next) => next[1] < best[1] ? next : best)[0];
}

/** The pane next to `paneId` on each side (`paneInDirection`), for swaps and the palette. */
export function paneNeighbors(layout: PaneLayout, paneId: string): Partial<Record<PaneDirection, Pane>> {
  const neighbors: Partial<Record<PaneDirection, Pane>> = {};
  for (const direction of paneDirections) {
    const pane = paneInDirection(layout, paneId, direction);
    if (pane) neighbors[direction] = pane;
  }
  return neighbors;
}
