import { describe, expect, it } from "vitest";
import { accumulateZoom, idleZoom, ZOOM_IDLE_MS, type ZoomInput } from "./terminal-zoom";

const pixels = (deltaY: number): ZoomInput => ({ kind: "wheel", deltaY, deltaMode: WheelEvent.DOM_DELTA_PIXEL });

/** Feeds inputs 16 ms apart (one per frame) and returns the steps each produced. */
function run(inputs: ZoomInput[], start = idleZoom) {
  let state = start;
  let now = 1_000;
  return inputs.map((input) => {
    const result = accumulateZoom(state, input, now);
    state = result.state;
    now += 16;
    return result.steps;
  });
}

describe("accumulateZoom", () => {
  it("takes one step per mouse wheel notch, whatever its size", () => {
    expect(run([
      { kind: "wheel", deltaY: -3, deltaMode: WheelEvent.DOM_DELTA_LINE },
      { kind: "wheel", deltaY: 1, deltaMode: WheelEvent.DOM_DELTA_PAGE },
      pixels(-100),
      pixels(120),
    ])).toEqual([1, -1, 1, -1]);
  });

  it("adds small pinch deltas up and steps once they make a whole step, keeping what is left", () => {
    // 10 px of wheel distance (or a tenth of a natural-log scale) is one step.
    expect(run([pixels(-4), pixels(-4), pixels(-4), pixels(-4), pixels(-4)])).toEqual([0, 0, 1, 0, 1]);
    expect(run([pixels(3), pixels(3), pixels(3), pixels(3)])).toEqual([0, 0, 0, -1]);
  });

  it("steps by a pinch's scale, so pinching to twice the size and back ends where it began", () => {
    const out = run([1.2, 1.2, 1.2, 1.2].map((ratio) => ({ kind: "scale", ratio })));
    // ln(1.2) is 0.182 per event: 0.18, 0.36, 0.55, 0.73 so far, so 1, 3, 5, 7 steps.
    expect(out).toEqual([1, 2, 2, 2]);
    const back = run([1 / 1.2, 1 / 1.2, 1 / 1.2, 1 / 1.2].map((ratio) => ({ kind: "scale", ratio })));
    expect(back.reduce((sum, steps) => sum + steps, 0)).toBe(-7);
  });

  it("drops a leftover part step after a pause, and when the direction turns", () => {
    const first = accumulateZoom(idleZoom, pixels(-8), 0);
    expect(first.steps).toBe(0);
    expect(accumulateZoom(first.state, pixels(-4), ZOOM_IDLE_MS - 1).steps).toBe(1);
    expect(accumulateZoom(first.state, pixels(-4), ZOOM_IDLE_MS + 1).steps).toBe(0);
    expect(accumulateZoom(first.state, pixels(4), 16).steps).toBe(0);
    expect(accumulateZoom(accumulateZoom(first.state, pixels(4), 16).state, pixels(6), 32).steps).toBe(-1);
  });

  it("ignores no movement and nonsense", () => {
    expect(run([pixels(0), { kind: "scale", ratio: 1 }, { kind: "scale", ratio: 0 }, { kind: "scale", ratio: Number.NaN }, pixels(Number.NaN)]))
      .toEqual([0, 0, 0, 0, 0]);
  });
});
