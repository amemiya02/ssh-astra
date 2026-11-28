import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalSize } from "@/lib/ipc/terminal";
import { CHROME_SETTLE_MS, COLUMN_SETTLE_MS, coalesceResizes, createScreenResizer, holdSizeOverlays, RESIZE_SEND_MS, SHORT_HISTORY_ROWS } from "./terminal-resize";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const write = (xterm: Terminal, text: string) => new Promise<void>((resolve) => xterm.write(text, resolve));

/** A Terminal whose screen history is longer than the short-history limit. */
async function longTerminal() {
  const xterm = new Terminal({ cols: 80, rows: 24 });
  // xterm parses on its own timers.
  vi.useRealTimers();
  await write(xterm, "line\r\n".repeat(SHORT_HISTORY_ROWS + 10));
  vi.useFakeTimers();
  return xterm;
}

const sizeOf = (xterm: Terminal) => ({ cols: xterm.cols, rows: xterm.rows });

/** A resizer that has already fitted the screen once, at its current size. */
function shownResizer(xterm: Terminal, measure: () => TerminalSize | undefined) {
  let primed = false;
  const resizer = createScreenResizer(xterm, () => primed ? measure() : sizeOf(xterm));
  resizer.fit();
  primed = true;
  return resizer;
}

describe("createScreenResizer", () => {
  it("applies rows at once and columns once the size stops changing", async () => {
    const xterm = await longTerminal();
    let target: TerminalSize = { cols: 90, rows: 30 };
    const resizer = shownResizer(xterm, () => target);
    resizer.fit();
    expect(sizeOf(xterm)).toEqual({ cols: 80, rows: 30 });
    vi.advanceTimersByTime(COLUMN_SETTLE_MS - 1);
    target = { cols: 100, rows: 32 };
    resizer.fit();
    expect(sizeOf(xterm)).toEqual({ cols: 80, rows: 32 });
    vi.advanceTimersByTime(COLUMN_SETTLE_MS - 1);
    expect(xterm.cols).toBe(80);
    vi.advanceTimersByTime(1);
    expect(sizeOf(xterm)).toEqual({ cols: 100, rows: 32 });
    resizer.dispose();
    xterm.dispose();
  });

  it("applies both at once while the screen history is short", () => {
    const xterm = new Terminal({ cols: 80, rows: 24 });
    const resizer = createScreenResizer(xterm, () => ({ cols: 100, rows: 30 }));
    resizer.fit();
    expect(sizeOf(xterm)).toEqual({ cols: 100, rows: 30 });
    resizer.dispose();
    xterm.dispose();
  });

  it("drops a waiting column change when the width comes back", async () => {
    const xterm = await longTerminal();
    let target: TerminalSize = { cols: 100, rows: 24 };
    const resizer = shownResizer(xterm, () => target);
    resizer.fit();
    target = { cols: 80, rows: 24 };
    resizer.fit();
    const resize = vi.spyOn(xterm, "resize");
    vi.advanceTimersByTime(COLUMN_SETTLE_MS);
    expect(resize).not.toHaveBeenCalled();
    expect(sizeOf(xterm)).toEqual({ cols: 80, rows: 24 });
    resizer.dispose();
    xterm.dispose();
  });

  it("leaves the columns for later when the screen is hidden by then", async () => {
    const xterm = await longTerminal();
    let target: TerminalSize | undefined = { cols: 100, rows: 24 };
    const resizer = shownResizer(xterm, () => target);
    resizer.fit();
    target = undefined;
    vi.advanceTimersByTime(COLUMN_SETTLE_MS);
    expect(xterm.cols).toBe(80);
    target = { cols: 100, rows: 24 };
    resizer.fit();
    vi.advanceTimersByTime(COLUMN_SETTLE_MS);
    expect(xterm.cols).toBe(100);
    resizer.dispose();
    xterm.dispose();
  });

  it("fits a screen at once when it is first measured or shown again", async () => {
    const xterm = await longTerminal();
    let target: TerminalSize | undefined = { cols: 100, rows: 24 };
    const resizer = createScreenResizer(xterm, () => target);
    resizer.fit();
    expect(xterm.cols).toBe(100);
    target = undefined;
    resizer.fit();
    target = { cols: 90, rows: 24 };
    resizer.fit();
    expect(xterm.cols).toBe(90);
    target = { cols: 110, rows: 24 };
    resizer.fit();
    expect(xterm.cols).toBe(90);
    resizer.dispose();
    xterm.dispose();
  });

  it("reports each new size of a shown screen as measured, but not one first measured or shown again", async () => {
    const xterm = await longTerminal();
    let target: TerminalSize | undefined = { cols: 80, rows: 24 };
    const sizes: TerminalSize[] = [];
    const resizer = createScreenResizer(xterm, () => target, (size, resized) => resized && sizes.push(size));
    resizer.fit();
    resizer.fit();
    expect(sizes).toEqual([]);
    target = { cols: 100, rows: 30 };
    resizer.fit();
    // The columns still wait for the width to settle; the size shown is where the drag is.
    expect(sizes).toEqual([{ cols: 100, rows: 30 }]);
    vi.advanceTimersByTime(COLUMN_SETTLE_MS);
    resizer.fit();
    expect(sizes).toHaveLength(1);
    target = undefined;
    resizer.fit();
    target = { cols: 90, rows: 20 };
    resizer.fit();
    expect(sizes).toHaveLength(1);
    resizer.dispose();
    xterm.dispose();
  });

  it("fits quietly when the app's own chrome changes the height: at once, and with no size reported", async () => {
    const xterm = await longTerminal();
    let target: TerminalSize = { cols: 80, rows: 24 };
    const sizes: TerminalSize[] = [];
    const resizer = createScreenResizer(xterm, () => target, (size, resized) => resized && sizes.push(size));
    resizer.fit();
    // A bar below the screen takes two rows.
    target = { cols: 80, rows: 22 };
    resizer.fit({ quiet: true });
    expect(sizeOf(xterm)).toEqual({ cols: 80, rows: 22 });
    // The layout's own resize notice then finds nothing new.
    resizer.fit();
    expect(sizes).toEqual([]);
    target = { cols: 80, rows: 20 };
    resizer.fit();
    expect(sizes).toEqual([{ cols: 80, rows: 20 }]);
    resizer.dispose();
    xterm.dispose();
  });

  it("reports no size overlay for the resizes that follow a change of the Window's chrome", async () => {
    const xterm = await longTerminal();
    let target: TerminalSize = { cols: 80, rows: 24 };
    const sizes: [TerminalSize, boolean][] = [];
    const resizer = createScreenResizer(xterm, () => target, (size, resized) => sizes.push([size, resized]));
    resizer.fit();
    // Focus mode hides the rail, the sidebar and the status bar of every Terminal at once.
    holdSizeOverlays();
    target = { cols: 120, rows: 30 };
    resizer.fit();
    expect(sizes.at(-1)).toEqual([{ cols: 120, rows: 30 }, false]);
    vi.advanceTimersByTime(CHROME_SETTLE_MS);
    target = { cols: 110, rows: 30 };
    resizer.fit();
    expect(sizes.at(-1)).toEqual([{ cols: 110, rows: 30 }, true]);
    resizer.dispose();
    xterm.dispose();
  });

  it("tells every new size it measures, the first, a quiet one and one shown again, for the status bar", async () => {
    const xterm = await longTerminal();
    let target: TerminalSize | undefined = { cols: 80, rows: 24 };
    const sizes: [TerminalSize, boolean][] = [];
    const resizer = createScreenResizer(xterm, () => target, (size, resized) => sizes.push([size, resized]));
    resizer.fit();
    resizer.fit();
    target = { cols: 80, rows: 22 };
    resizer.fit({ quiet: true });
    target = { cols: 100, rows: 30 };
    resizer.fit();
    target = undefined;
    resizer.fit();
    target = { cols: 90, rows: 20 };
    resizer.fit();
    target = undefined;
    resizer.fit();
    target = { cols: 90, rows: 20 };
    resizer.fit();
    expect(sizes).toEqual([
      [{ cols: 80, rows: 24 }, false],
      [{ cols: 80, rows: 22 }, false],
      [{ cols: 100, rows: 30 }, true],
      [{ cols: 90, rows: 20 }, false],
    ]);
    resizer.dispose();
    xterm.dispose();
  });

  it("does nothing after dispose", async () => {
    const xterm = await longTerminal();
    const resizer = shownResizer(xterm, () => ({ cols: 100, rows: 24 }));
    resizer.fit();
    resizer.dispose();
    vi.advanceTimersByTime(COLUMN_SETTLE_MS);
    expect(xterm.cols).toBe(80);
    xterm.dispose();
  });
});

describe("coalesceResizes", () => {
  function sender() {
    const sent: [number, TerminalSize][] = [];
    const pending: (() => void)[] = [];
    const resizes = coalesceResizes((id, size) => {
      sent.push([id, size]);
      return new Promise<void>((resolve) => pending.push(resolve));
    });
    const settle = async () => {
      pending.splice(0).forEach((resolve) => resolve());
      await vi.advanceTimersByTimeAsync(0);
    };
    return { resizes, sent, settle };
  }

  it("sends nothing before the backend is ready, then the current size", () => {
    const { resizes, sent } = sender();
    resizes.request({ cols: 81, rows: 24 });
    resizes.request({ cols: 82, rows: 24 });
    expect(sent).toEqual([]);
    resizes.attach(7, { cols: 82, rows: 24 });
    expect(sent).toEqual([[7, { cols: 82, rows: 24 }]]);
  });

  it("sends a burst of changes as the first and the last", async () => {
    const { resizes, sent, settle } = sender();
    resizes.attach(7, { cols: 80, rows: 24 });
    await settle();
    await vi.advanceTimersByTimeAsync(RESIZE_SEND_MS);
    for (let rows = 25; rows <= 35; rows++) resizes.request({ cols: 80, rows });
    await settle();
    await vi.advanceTimersByTimeAsync(RESIZE_SEND_MS);
    await settle();
    expect(sent).toEqual([
      [7, { cols: 80, rows: 24 }],
      [7, { cols: 80, rows: 25 }],
      [7, { cols: 80, rows: 35 }],
    ]);
  });

  it("always sends the last size, even while one is still on its way", async () => {
    const { resizes, sent, settle } = sender();
    resizes.attach(7, { cols: 80, rows: 24 });
    resizes.request({ cols: 90, rows: 24 });
    resizes.request({ cols: 100, rows: 30 });
    expect(sent).toHaveLength(1);
    await settle();
    await vi.advanceTimersByTimeAsync(RESIZE_SEND_MS);
    expect(sent.at(-1)).toEqual([7, { cols: 100, rows: 30 }]);
    expect(sent).toHaveLength(2);
  });

  it("skips a size the backend already has", async () => {
    const { resizes, sent, settle } = sender();
    resizes.attach(7, { cols: 80, rows: 24 });
    resizes.request({ cols: 90, rows: 24 });
    resizes.request({ cols: 80, rows: 24 });
    await settle();
    await vi.advanceTimersByTimeAsync(RESIZE_SEND_MS);
    expect(sent).toEqual([[7, { cols: 80, rows: 24 }]]);
  });

  it("stops sending once detached and sends to a newly attached backend", async () => {
    const { resizes, sent, settle } = sender();
    resizes.attach(7, { cols: 80, rows: 24 });
    resizes.request({ cols: 90, rows: 24 });
    resizes.detach();
    await settle();
    await vi.advanceTimersByTimeAsync(RESIZE_SEND_MS);
    expect(sent).toEqual([[7, { cols: 80, rows: 24 }]]);
    resizes.attach(8, { cols: 90, rows: 24 });
    expect(sent.at(-1)).toEqual([8, { cols: 90, rows: 24 }]);
  });

  it("keeps sending after a failed send", async () => {
    const sent: TerminalSize[] = [];
    const resizes = coalesceResizes(async (_id, size) => {
      sent.push(size);
      throw new Error("gone");
    });
    resizes.attach(7, { cols: 80, rows: 24 });
    resizes.request({ cols: 90, rows: 24 });
    await vi.advanceTimersByTimeAsync(RESIZE_SEND_MS);
    expect(sent).toEqual([{ cols: 80, rows: 24 }, { cols: 90, rows: 24 }]);
  });
});
