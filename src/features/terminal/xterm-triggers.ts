import type { IBuffer, IMarker, Terminal } from "@xterm/xterm";
import type { AnsiHue } from "@/theme/monogram-ink";
import { manualHighlightColors } from "@/theme/terminal-themes";
import { requestTriggerHits } from "./terminal-highlight-jobs";
import { highlightExpression, matchPatternLines, maxHighlightLineLength, type PatternHit } from "./terminal-highlighting";
import { minTriggerSendCooldownSeconds, triggerApplies, triggerPatternProblem, type Trigger, type TriggerTarget } from "./triggers";
import { rowText } from "./xterm-word-highlights";

/** One logical line's rows, by code unit offsets into its text; `offset` counts rows from its first. */
interface Part {
  offset: number;
  start: number;
  end: number;
}

/** A logical line of the buffer. Each Trigger fires at most once on it, however often it is matched. */
interface LineState {
  /** On the line's first row; disposed once no snapshot or the cursor holds the line. */
  marker: IMarker;
  fired: Set<string>;
  refs: number;
  /** Written before the Triggers looked (a restored screen): never fires. */
  skip: boolean;
}

interface Snapshot {
  state: LineState;
  text: string;
  parts: Part[];
}

/** At most this many rows above the cursor are read after one screen write, e.g. after a burst of output. */
const maxScanRows = 500;
const maxQueuedLines = 1_000;
const maxBatchSize = 64;
/** Rows painted by highlight or hint Triggers; older ones lose their paint. */
const maxPaintedRows = 500;
const maxHintCells = 40;

function readLine(buffer: IBuffer, first: number, cols: number) {
  let text = "";
  const parts: Part[] = [];
  let row = first;
  let line = buffer.getLine(row);
  while (line) {
    const next = buffer.getLine(row + 1);
    const wraps = next?.isWrapped === true;
    if (text.length < maxHighlightLineLength) {
      let columns = Math.min(cols, line.length);
      if (wraps && next.getCell(0)?.getWidth() === 2) {
        const lastCell = line.getCell(columns - 1);
        // xterm leaves an empty cell if a wide glyph has to wrap to the next row.
        if (lastCell?.getCode() === 0 && lastCell.getWidth() === 1) columns--;
      }
      const start = text.length;
      text += line.translateToString(!wraps, 0, columns);
      parts.push({ offset: row - first, start, end: text.length });
    }
    row++;
    if (!wraps) break;
    line = next;
  }
  return { text: text.slice(0, maxHighlightLineLength), parts, next: Math.max(row, first + 1) };
}

export interface TerminalTriggers {
  /** Stops matching, e.g. while a moved tab's screen is written back. */
  suspend(): void;
  /** Matches again from the cursor's line on; nothing written so far fires. */
  resume(): void;
  dispose(): void;
}

/**
 * Runs Triggers on a Terminal's normal-screen output: each logical line, without control sequences
 * and cut to `maxHighlightLineLength`, as it completes and while it is still being written (a prompt).
 * Regular expressions run on the keyword highlight Worker, under its timeout; a rule that times out is
 * skipped in this Terminal until the Triggers change. Highlight and hint actions paint here; `onFire`
 * hears every firing (the caller notifies).
 */
export function attachTriggers(xterm: Terminal, options: {
  triggers(): readonly Trigger[];
  target(): TriggerTarget;
  onFire?(trigger: Trigger, line: string): void;
  now?(): number;
}): TerminalTriggers {
  const now = options.now ?? (() => performance.now());
  const lastFired = new Map<string, number>();
  const expressions = new WeakMap<Trigger, RegExp>();
  const usable = new WeakMap<Trigger, boolean>();
  const skipped = new Set<string>();
  let skippedFor: readonly Trigger[] | undefined;
  let workerAvailable = true;
  let queue: Snapshot[] = [];
  let cancelBatch: (() => void) | undefined;
  let inFlight: Snapshot[] = [];
  /** The line the cursor was on at the last look: where the next look starts. */
  let current: LineState | undefined;
  let suspended = false;
  let disposed = false;
  let needsBaseline = false;
  let painted: IMarker[] = [];
  let cols = xterm.cols;

  const release = (state: LineState) => {
    if (--state.refs <= 0) state.marker.dispose();
  };
  const retain = (state: LineState) => {
    state.refs++;
    return state;
  };
  const newState = (row: number, skip = false): LineState | undefined => {
    const buffer = xterm.buffer.active;
    const marker = xterm.registerMarker(row - buffer.baseY - buffer.cursorY) as IMarker | undefined;
    return marker && { marker, fired: new Set(), refs: 1, skip };
  };
  const setCurrent = (state: LineState | undefined) => {
    if (current === state) return;
    if (current) release(current);
    current = state;
  };
  const dropQueue = () => {
    cancelBatch?.();
    cancelBatch = undefined;
    [...inFlight, ...queue].forEach(({ state }) => release(state));
    inFlight = [];
    queue = [];
  };

  function activeRules(): Trigger[] {
    const all = options.triggers();
    if (skippedFor !== all) {
      skippedFor = all;
      skipped.clear();
    }
    const target = options.target();
    const valid = (rule: Trigger) => {
      let result = usable.get(rule);
      if (result === undefined) {
        result = triggerPatternProblem(rule.kind, rule.pattern) === null;
        usable.set(rule, result);
      }
      return result;
    };
    return all.filter((rule) => rule.enabled && !skipped.has(rule.id) && triggerApplies(rule, target) && valid(rule));
  }

  function matchHere(snapshots: Snapshot[], rules: Trigger[]): PatternHit[][] {
    const matchers = rules.map((rule, index) => {
      let expression = expressions.get(rule);
      if (!expression) {
        expression = highlightExpression(rule.kind, rule.pattern);
        expressions.set(rule, expression);
      }
      return { index, expression };
    });
    return matchPatternLines(snapshots.map(({ text }) => text), matchers);
  }

  function remember(marker: IMarker) {
    painted.push(marker);
    if (painted.length > maxPaintedRows) painted.shift()!.dispose();
  }

  function rowMarker(row: number) {
    const buffer = xterm.buffer.active;
    return xterm.registerMarker(row - buffer.baseY - buffer.cursorY) as IMarker | undefined;
  }

  function paintHighlight({ state, parts }: Snapshot, ranges: PatternHit["ranges"], hue: AnsiHue) {
    const { background, foreground } = manualHighlightColors(xterm.options.theme ?? {})[hue];
    const buffer = xterm.buffer.active;
    for (const part of parts) {
      const inRow = ranges.filter(([start, end]) => start < part.end && end > part.start);
      if (!inRow.length) continue;
      const row = state.marker.line + part.offset;
      const { columns, widths } = rowText(buffer, row, xterm.cols);
      const marker = rowMarker(row);
      if (!marker) continue;
      for (const [start, end] of inRow) {
        const x = columns[Math.max(start, part.start) - part.start];
        const last = columns[Math.min(end, part.end) - part.start - 1];
        if (x === undefined || last === undefined) continue;
        xterm.registerDecoration({ marker, x, width: last + widths[last]! - x, backgroundColor: background, foregroundColor: foreground });
      }
      remember(marker);
    }
  }

  function paintHint({ state, parts }: Snapshot, label: string) {
    const marker = rowMarker(state.marker.line + (parts.at(-1)?.offset ?? 0));
    if (!marker) return;
    const width = Math.max(1, Math.min(Array.from(label).length + 2, maxHintCells, Math.floor(xterm.cols / 2)));
    const decoration = xterm.registerDecoration({ marker, x: 0, width, anchor: "right", layer: "top" });
    let styled: HTMLElement | undefined;
    decoration?.onRender((element) => {
      const { fontFamily, fontSize, theme } = xterm.options;
      Object.assign(element.style, {
        fontFamily: fontFamily ?? "",
        fontSize: fontSize ? `${fontSize}px` : "",
        color: theme?.foreground ?? "",
      });
      if (styled === element) return;
      styled = element;
      element.classList.add("terminal-trigger-hint");
      element.textContent = label;
    });
    remember(marker);
  }

  function fire(rule: Trigger, snapshot: Snapshot, ranges: PatternHit["ranges"]) {
    const { state } = snapshot;
    if (state.skip || state.fired.has(rule.id) || state.marker.isDisposed) return;
    state.fired.add(rule.id);
    const time = now();
    const last = lastFired.get(rule.id);
    const cooldown = rule.action.type === "send" ? Math.max(rule.cooldownSeconds, minTriggerSendCooldownSeconds) : rule.cooldownSeconds;
    if (last !== undefined && time - last < cooldown * 1_000) return;
    lastFired.set(rule.id, time);
    if (xterm.buffer.active.type === "normal") {
      if (rule.action.type === "highlight") paintHighlight(snapshot, ranges, rule.action.hue);
      else if (rule.action.type === "hint") paintHint(snapshot, rule.action.text || rule.name);
    }
    options.onFire?.(rule, snapshot.text);
  }

  function apply(snapshots: Snapshot[], rules: Trigger[], hits: PatternHit[][]) {
    for (const [index, snapshot] of snapshots.entries()) {
      if (!suspended) {
        for (const { rule, ranges } of hits[index] ?? []) fire(rules[rule]!, snapshot, ranges);
      }
      release(snapshot.state);
    }
  }

  function pump() {
    if (cancelBatch || !queue.length) return;
    const rules = activeRules();
    if (!workerAvailable || !rules.some(({ kind }) => kind === "regex")) {
      const batch = queue;
      queue = [];
      apply(batch, rules, matchHere(batch, rules));
      return;
    }
    const batch = queue.splice(0, maxBatchSize);
    inFlight = batch;
    const patterns = rules.map(({ pattern, kind }) => ({ pattern, kind, enabled: true }));
    cancelBatch = requestTriggerHits({ lines: batch.map(({ text }) => text), rules: patterns }, (result) => {
      cancelBatch = undefined;
      inFlight = [];
      if ("hits" in result) {
        apply(batch, rules, result.hits);
      } else {
        if ("unavailable" in result) workerAvailable = false;
        else skipped.add(rules[result.timedOut]!.id);
        queue.unshift(...batch);
      }
      pump();
    });
  }

  function look() {
    const buffer = xterm.buffer.active;
    if (suspended || buffer.type !== "normal") return;
    if (!activeRules().length) {
      // Nothing to match: output from now on is what a Trigger turned on later sees first.
      setCurrent(undefined);
      needsBaseline = true;
      return;
    }
    let lineStart = buffer.baseY + buffer.cursorY;
    while (lineStart > 0 && buffer.getLine(lineStart)?.isWrapped) lineStart--;
    if (needsBaseline) {
      needsBaseline = false;
      setCurrent(newState(lineStart, true));
      return;
    }

    const resumeAt = () => {
      let row = Math.max(0, lineStart - maxScanRows);
      while (row < lineStart && buffer.getLine(row)?.isWrapped) row++;
      return row;
    };
    let row: number;
    let reuse: LineState | undefined;
    if (current && !current.marker.isDisposed) {
      // The cursor moved up (e.g. `clear`): only its own line is new.
      row = Math.min(current.marker.line, lineStart);
      if (row === current.marker.line) reuse = current;
      if (lineStart - row > maxScanRows) {
        row = resumeAt();
        reuse = undefined;
      }
    } else {
      row = resumeAt();
    }

    const snapshots: Snapshot[] = [];
    while (row < lineStart) {
      const line = readLine(buffer, row, xterm.cols);
      const state = reuse ? retain(reuse) : newState(row);
      reuse = undefined;
      if (state && line.text) snapshots.push({ state, text: line.text, parts: line.parts });
      else if (state) release(state);
      row = line.next;
    }
    setCurrent(reuse ?? newState(lineStart));
    const tail = readLine(buffer, lineStart, xterm.cols);
    if (current && tail.text && !current.skip) snapshots.push({ state: retain(current), text: tail.text, parts: tail.parts });
    if (!snapshots.length) return;
    queue.push(...snapshots);
    while (queue.length > maxQueuedLines) release(queue.shift()!.state);
    pump();
  }

  const subscriptions = [
    xterm.onWriteParsed(look),
    xterm.onResize((size) => {
      if (size.cols === cols) return;
      // Reflow moves text across rows; paint would no longer sit on its match.
      cols = size.cols;
      painted.forEach((marker) => marker.dispose());
      painted = [];
    }),
  ];

  return {
    suspend() {
      suspended = true;
      dropQueue();
    },
    resume() {
      if (disposed) return;
      suspended = false;
      dropQueue();
      setCurrent(undefined);
      needsBaseline = true;
      look();
    },
    dispose() {
      disposed = true;
      subscriptions.forEach((subscription) => subscription.dispose());
      dropQueue();
      setCurrent(undefined);
      painted.forEach((marker) => marker.dispose());
      painted = [];
    },
  };
}
