/**
 * Zooming a Terminal's font with Ctrl/Cmd and the wheel, or a trackpad pinch. A mouse wheel notch is
 * one font-size step. A pinch arrives as many small movements (Ctrl+wheel pixel deltas in Chromium
 * webviews, a gesture's scale in WebKit), so those add up and step only once they make a whole step:
 * the size follows the fingers instead of jumping by a step on every event.
 */

/** A pinch's share of a step, measured in natural-log scale: ln(scale) of 0.1 (about 10 %) is one step. */
const STEP = 0.1;
/** Chromium reports a pinch as wheel pixels of -100 × ln(scale), so 10 px make a step. */
const PIXELS_PER_LOG = 100;
/** A pixel delta this large is a wheel notch, not a pinch. */
const NOTCH_PIXELS = 50;
/** A part step left this long ago is dropped: the next pinch starts afresh. */
export const ZOOM_IDLE_MS = 300;

export type ZoomInput =
  | { kind: "wheel"; deltaY: number; deltaMode: number }
  /** A gesture's scale since its last change (event.scale / the previous one). */
  | { kind: "scale"; ratio: number };

export interface ZoomState {
  /** Steps made so far but not taken, between -1 and 1; positive enlarges. */
  readonly remainder: number;
  readonly at: number;
}

export const idleZoom: ZoomState = { remainder: 0, at: -Infinity };

/** Whole font-size steps `input` makes (positive enlarges), and what is left for the next one. */
export function accumulateZoom(state: ZoomState, input: ZoomInput, now: number): { steps: number; state: ZoomState } {
  if (input.kind === "wheel" && input.deltaY !== 0 && Number.isFinite(input.deltaY) &&
    (input.deltaMode !== WheelEvent.DOM_DELTA_PIXEL || Math.abs(input.deltaY) >= NOTCH_PIXELS)) {
    // A notch is one step and leaves nothing behind.
    return { steps: -Math.sign(input.deltaY), state: idleZoom };
  }
  const amount = input.kind === "scale"
    ? input.ratio > 0 ? Math.log(input.ratio) / STEP : 0
    : -input.deltaY / PIXELS_PER_LOG / STEP;
  if (!amount || !Number.isFinite(amount)) return { steps: 0, state };
  const kept = now - state.at > ZOOM_IDLE_MS || Math.sign(state.remainder) === -Math.sign(amount) ? 0 : state.remainder;
  const total = kept + amount;
  // Float sums such as 0.4 + 0.4 + 0.4 + 0.4 + 0.4 land a hair under a whole step.
  const steps = Math.trunc(total + Math.sign(total) * 1e-9) || 0;
  return { steps, state: { remainder: total - steps, at: now } };
}
