import { Terminal } from "@xterm/xterm";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
import { attachOutputTimes, outputTimeLabel } from "./output-times";

const terminals: Terminal[] = [];

afterEach(() => {
  terminals.splice(0).forEach((terminal) => terminal.dispose());
});

function screen(rows = 5, scrollback = 100) {
  const xterm = new Terminal({ cols: 20, rows, scrollback, allowProposedApi: true });
  terminals.push(xterm);
  return { xterm, times: attachOutputTimes(xterm) };
}

const write = (xterm: Terminal, text: string) => new Promise<void>((resolve) => xterm.write(text, resolve));

/** Output on the Terminal Channel: its arrival time, then its bytes. */
async function arrive(xterm: Terminal, times: ReturnType<typeof attachOutputTimes>, at: number | null, text: string) {
  times.arrived(at);
  await write(xterm, text);
}

const timesOf = (times: ReturnType<typeof attachOutputTimes>, lines: number) =>
  Array.from({ length: lines }, (_, line) => times.timeAt(line));

it("gives each row the arrival time of the output first printed on it", async () => {
  const { xterm, times } = screen();
  await arrive(xterm, times, 1_000, "$ sleep 5; echo hi\r\n");
  await arrive(xterm, times, 6_000, "hi\r\n$ ");
  expect(timesOf(times, 3)).toEqual([1_000, 6_000, 6_000]);
});

it("keeps a row's time when more output reaches it later", async () => {
  const { xterm, times } = screen();
  await arrive(xterm, times, 1_000, "progress 10%");
  await arrive(xterm, times, 2_000, "\rprogress 90%");
  await arrive(xterm, times, 3_000, "\r\ndone");
  expect(timesOf(times, 2)).toEqual([1_000, 3_000]);
});

it("gives rows output arriving close together the same time, and rows below the cursor none", async () => {
  const { xterm, times } = screen();
  await arrive(xterm, times, 1_000, "a\r\nb\r\n");
  await write(xterm, "c\r\nd");
  expect(timesOf(times, 5)).toEqual([1_000, 1_000, 1_000, 1_000, undefined]);
});

it("gives no time to rows written before any arrival time or while output replays", async () => {
  const { xterm, times } = screen();
  await write(xterm, "restored\r\nscreen\r\n");
  await arrive(xterm, times, 5_000, "live\r\n");
  await arrive(xterm, times, null, "replayed\r\n");
  await arrive(xterm, times, 9_000, "live again");
  expect(timesOf(times, 6)).toEqual([undefined, undefined, 5_000, undefined, 9_000, undefined]);
});

it("gives the row a full-screen program leaves the time output reached it after the program", async () => {
  const { xterm, times } = screen();
  await arrive(xterm, times, 1_000, "before\r\n");
  await arrive(xterm, times, 2_000, "\x1b[?1049hfull\r\nscreen\r\n");
  await arrive(xterm, times, 3_000, "\x1b[?1049lafter\r\n");
  expect(timesOf(times, 2)).toEqual([1_000, 3_000]);
  await arrive(xterm, times, 4_000, "\x1b[?1049hagain");
  await arrive(xterm, times, 5_000, "\x1b[?1049l$ ");
  expect(timesOf(times, 3)).toEqual([1_000, 3_000, 5_000]);
});

it("forgets the times of trimmed screen history, keeping the oldest rows' time", async () => {
  const rows = 5;
  const scrollback = 20;
  const { xterm, times } = screen(rows, scrollback);
  for (let index = 0; index < 200; index++) await arrive(xterm, times, 1_000 + index * 1_000, `line ${index}\r\n`);
  const buffer = xterm.buffer.normal;
  expect(buffer.length).toBe(rows + scrollback);
  expect(times.retained()).toBeLessThanOrEqual(rows + scrollback);
  // The oldest row kept is "line 176"; its time stays with it.
  expect(buffer.getLine(0)?.translateToString(true)).toBe("line 176");
  expect(times.timeAt(0)).toBe(1_000 + 176 * 1_000);

  // One long burst: its first row is trimmed, the rest keep the burst's time.
  await arrive(xterm, times, 500_000, Array.from({ length: 40 }, (_, index) => `burst ${index}`).join("\r\n"));
  expect(times.retained()).toBeLessThanOrEqual(rows + scrollback);
  expect(timesOf(times, rows + scrollback).every((time) => time === 500_000)).toBe(true);
});

it("gives rows after the screen is cleared only their new times", async () => {
  const { xterm, times } = screen(5, 20);
  for (let index = 0; index < 40; index++) await arrive(xterm, times, 1_000 + index * 1_000, `line ${index}\r\n`);
  xterm.clear();
  await write(xterm, "");
  expect(timesOf(times, 5)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  await arrive(xterm, times, 90_000, "fresh");
  expect(times.timeAt(0)).toBe(90_000);
});

describe("outputTimeLabel", () => {
  const at = (hours: number, minutes: number, seconds: number, ms = 0) => new Date(2026, 10, 29, hours, minutes, seconds, ms).getTime();
  const command = (line: number, startedAt: number) => ({ line, startedAt });

  it("shows the local time of day", () => {
    expect(outputTimeLabel(at(9, 5, 7, 900), 3, "clock", [])).toBe("09:05:07");
    expect(outputTimeLabel(at(23, 59, 59), 3, "clock", [])).toBe("23:59:59");
  });

  it("shows how long after the start of the command above the row its output arrived", () => {
    const started = at(10, 0, 0);
    const commands = [command(0, at(9, 0, 0)), command(4, started)];
    expect(outputTimeLabel(started + 340, 5, "sinceCommand", commands)).toBe("+0.3s");
    expect(outputTimeLabel(started + 59_990, 6, "sinceCommand", commands)).toBe("+59.9s");
    expect(outputTimeLabel(started + 65_000, 6, "sinceCommand", commands)).toBe("+1:05");
    expect(outputTimeLabel(started + 3_725_000, 6, "sinceCommand", commands)).toBe("+1:02:05");
  });

  it("counts output that arrived just before its command's start was reported from that start", () => {
    const started = at(10, 0, 0);
    expect(outputTimeLabel(started - 40, 5, "sinceCommand", [command(4, started)])).toBe("+0.0s");
  });

  it("counts a prompt drawn before its command from the command before it", () => {
    const commands = [command(0, at(9, 0, 0)), command(4, at(10, 0, 0))];
    expect(outputTimeLabel(at(9, 0, 30), 4, "sinceCommand", commands)).toBe("+30.0s");
  });

  it("falls back to the time of day for rows no command came before", () => {
    expect(outputTimeLabel(at(8, 0, 1), 2, "sinceCommand", [command(4, at(9, 0, 0))])).toBe("08:00:01");
    expect(outputTimeLabel(at(8, 0, 1), 2, "sinceCommand", [])).toBe("08:00:01");
  });
});
