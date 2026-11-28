/**
 * Local echo (docs/adr/0006-local-echo-over-the-screen.md): the characters typed at a remote shell
 * prompt, predicted before the Host echoes them, confirmed or dropped by reading the line the Host
 * draws. Pure: `xterm-local-echo.ts` reads the screen and draws what `shown()` returns.
 */

/** Off, only while echo latency is high, or always. */
export type LocalEchoMode = "off" | "auto" | "on";
export const localEchoModes: readonly LocalEchoMode[] = ["off", "auto", "on"];

/** Auto shows predictions once smoothed echo latency reaches this, in ms... */
export const AUTO_SHOW_MS = 50;
/** ...and hides them again at this or less. */
export const AUTO_HIDE_MS = 30;
/** The shortest wait for an echo before it counts as missing, in ms; else three times the latency. */
export const MIN_ECHO_TIMEOUT_MS = 1_000;
/** The weight of a new sample in the smoothed echo latency. */
const SAMPLE_WEIGHT = 1 / 8;

/** The input line of a shell prompt as the screen shows it. */
export interface EchoScreen {
  /** Which prompt the line belongs to: a new prompt is a new value. */
  prompt: unknown;
  /** The input from the prompt's end up to the cursor. */
  text: string;
  /** The cursor's column. */
  column: number;
  /** The first column of the cursor's row that belongs to the input. */
  rowStart: number;
  cols: number;
  /** No output is waiting to be written, so the line is the Host's latest. */
  settled: boolean;
}

/** What to draw over the screen: one character per cell (a blank for a deleted one), then a cursor. */
export interface EchoCells {
  cells: { column: number; char: string }[];
  cursor: number;
}

const printable = /^[\x20-\x7e]$/;
const printableText = /^[\x20-\x7e]*$/;

/**
 * The cells that turn the screen's line into `expected`, from the first column where they differ.
 * `undefined` when that is not possible on the cursor's row in one-column characters.
 */
export function echoCells(screen: EchoScreen, expected: string): EchoCells | undefined {
  const { text, column, rowStart, cols } = screen;
  let same = 0;
  while (same < text.length && same < expected.length && text[same] === expected[same]) same++;
  const removed = text.slice(same);
  const added = expected.slice(same);
  if (!printableText.test(removed) || !printableText.test(added)) return;
  const start = column - removed.length;
  const cursor = start + added.length;
  if (start < rowStart || cursor >= cols) return;
  const cells = [];
  // A deletion also covers the real cursor, at the old end of the line.
  const covered = added.length < removed.length ? removed.length + 1 : added.length;
  for (let i = 0; i < covered; i++) cells.push({ column: start + i, char: added[i] ?? " " });
  return { cells, cursor };
}

interface Options {
  mode(): LocalEchoMode;
  /** Smoothed echo latency measured before, in ms. */
  latency?: number;
  /** A keystroke's echo arrived; `smoothed` is the new smoothed echo latency. */
  onSample?(smoothed: number): void;
  /** A prediction was wrong or its echo did not come in time. */
  onMiss?(): void;
}

interface Expected {
  text: string;
  sentAt: number;
}

export type LocalEcho = ReturnType<typeof createLocalEcho>;

export function createLocalEcho({ mode, latency: measured, onSample, onMiss }: Options) {
  let latency = measured;
  let showing = measured !== undefined && measured >= AUTO_SHOW_MS;
  /** The line when the first pending keystroke was typed, and the line after each keystroke. */
  let base = "";
  let expected: Expected[] = [];
  let confirmed = 0;
  let prompt: unknown;
  /** Other input reached the shell while keystrokes were pending: the line may now differ for that reason. */
  let foreign = false;
  /** The pending keystrokes timed out: still matched to learn the latency, never drawn. */
  let expired = false;
  /** An editing key was typed; the cursor may move until the next output. */
  let editing = false;
  /** The prompt at which a prediction was wrong. */
  let paused: unknown;

  const clear = () => {
    base = "";
    expected = [];
    confirmed = 0;
    prompt = undefined;
    foreign = false;
    expired = false;
  };
  const miss = () => {
    paused = prompt;
    onMiss?.();
  };
  const sample = (ms: number) => {
    latency = latency === undefined ? ms : latency + (ms - latency) * SAMPLE_WEIGHT;
    if (latency >= AUTO_SHOW_MS) showing = true;
    else if (latency <= AUTO_HIDE_MS) showing = false;
    onSample?.(latency);
  };
  const deadline = (): number | undefined => {
    const next = expected[confirmed];
    return next && !expired ? next.sentAt + Math.max(MIN_ECHO_TIMEOUT_MS, 3 * (latency ?? 0)) : undefined;
  };

  /** Input that is not predicted reached the shell: it may edit the line or move the cursor. */
  const other = () => {
    editing = true;
    if (expected.length) foreign = true;
  };

  return {
    /** The user typed `data`; `screen` is the line now, or `undefined` when nothing may be predicted. */
    input(data: string, screen: EchoScreen | undefined, now: number) {
      const erase = data === "\x7f" || data === "\b";
      if (!erase && !printable.test(data)) {
        other();
        return;
      }
      if (!screen || (expected.length > 0 && screen.prompt !== prompt)) {
        clear();
        return;
      }
      const pending = expected.length > 0;
      const last = expected.at(-1)?.text ?? screen.text;
      const next = erase ? last.slice(0, -1) : last + data;
      const predictable = paused !== screen.prompt && !foreign && !expired && (pending || (!editing && screen.settled)) &&
        (!erase || (last.length > 0 && printable.test(last.at(-1)!))) && echoCells(screen, next) !== undefined;
      if (!predictable) {
        if (pending) foreign = true;
        return;
      }
      if (!pending) {
        base = screen.text;
        prompt = screen.prompt;
      }
      expected.push({ text: next, sentAt: now });
    },
    /** Output was written; `screen` is the line now, or `undefined` when the prompt went away. */
    observe(screen: EchoScreen | undefined, now: number) {
      editing = false;
      if (!expected.length) return;
      if (!screen || screen.prompt !== prompt) {
        clear();
        return;
      }
      // The newest state the line shows: a later one also covers a deletion the shell has not processed yet,
      // and an earlier one is an echo still catching up.
      let match = expected.length - 1;
      while (match >= 0 && expected[match]!.text !== screen.text) match--;
      if (match === -1 && screen.text !== base) {
        if (!foreign && !expired) miss();
        clear();
        return;
      }
      if (match < confirmed) return;
      confirmed = match + 1;
      sample(now - expected[match]!.sentAt);
      if (confirmed === expected.length) clear();
    },
    /** Rolls back predictions whose echo is overdue at `now`. */
    expire(now: number) {
      const due = deadline();
      if (due === undefined || now < due) return;
      miss();
      expired = true;
    },
    /** The app typed something into the shell (a Broadcast, a suggestion); it is never predicted. */
    other,
    /** Keystrokes wait for their echo. */
    pending: () => expected.length > 0,
    /** Drops every prediction, as when the line can no longer be read. */
    reset: clear,
    /** When the next pending keystroke's echo is overdue. */
    /** When the next pending keystroke's echo is overdue. */
    deadline,
    /** The line to draw over the screen, while predictions are pending and shown. */
    shown(): string | undefined {
      const visible = mode() === "on" || (mode() === "auto" && showing);
      return visible && !expired && expected.length ? expected.at(-1)!.text : undefined;
    },
    /** The smoothed echo latency in ms, once measured. */
    latency: () => latency,
  };
}
