import { describe, expect, it } from "vitest";
import { createLocalEcho, echoCells, type EchoScreen, type LocalEchoMode } from "./local-echo";

const prompt = { id: "prompt 1" };
/** The input line `text` up to the cursor, after a two-column prompt `$ ` on an 80-column row. */
const screen = (text: string, at = prompt): EchoScreen => ({ prompt: at, text, column: 2 + text.length, rowStart: 2, cols: 80, settled: true });

function engine(mode: LocalEchoMode = "on", latency?: number) {
  const samples: number[] = [];
  let misses = 0;
  const echo = createLocalEcho({
    mode: () => mode,
    latency,
    onSample: (smoothed) => samples.push(smoothed),
    onMiss: () => { misses++; },
  });
  return { echo, samples, misses: () => misses, setMode: (next: LocalEchoMode) => { mode = next; } };
}

describe("Local echo", () => {
  it("shows typed characters until the Host echoes them, confirming them in order", () => {
    const { echo, samples } = engine();
    echo.input("l", screen(""), 0);
    echo.input("s", screen(""), 10);
    expect(echo.shown()).toBe("ls");
    echo.observe(screen(""), 50);
    expect(echo.shown()).toBe("ls");
    echo.observe(screen("l"), 100);
    expect(echo.shown()).toBe("ls");
    expect(samples).toEqual([100]);
    echo.observe(screen("ls"), 120);
    expect(echo.shown()).toBeUndefined();
    expect(echo.deadline()).toBeUndefined();
    // 100 + (110 - 100) / 8
    expect(samples).toEqual([100, 101.25]);
  });

  it("confirms several keystrokes from one echo, sampling the newest", () => {
    const { echo, samples } = engine();
    echo.input("a", screen(""), 0);
    echo.input("b", screen(""), 20);
    echo.input("c", screen(""), 40);
    echo.observe(screen("abc"), 90);
    expect(echo.shown()).toBeUndefined();
    expect(samples).toEqual([50]);
  });

  it("predicts a deletion whether or not the deleted character was echoed yet", () => {
    const { echo, misses, samples } = engine();
    echo.input("a", screen(""), 0);
    echo.input("b", screen(""), 10);
    echo.input("\x7f", screen(""), 20);
    echo.input("c", screen(""), 30);
    expect(echo.shown()).toBe("ac");
    // The line may already include the deletion...
    echo.observe(screen("a"), 60);
    expect(samples).toEqual([40]);
    expect(echo.shown()).toBe("ac");
    // ...or the echo is still catching up.
    echo.observe(screen("ab"), 70);
    echo.observe(screen("a"), 80);
    expect(echo.shown()).toBe("ac");
    echo.observe(screen("ac"), 90);
    expect(echo.shown()).toBeUndefined();

    echo.input("\x7f", screen("ac"), 100);
    expect(echo.shown()).toBe("a");
    echo.observe(screen("a"), 150);
    expect(echo.shown()).toBeUndefined();
    expect(misses()).toBe(0);
  });

  it("rolls back when the Host echoes something else, and predicts nothing more at that prompt", () => {
    const { echo, misses } = engine();
    echo.input("l", screen(""), 0);
    echo.input("s", screen(""), 10);
    echo.observe(screen("xs"), 60);
    expect(echo.shown()).toBeUndefined();
    expect(misses()).toBe(1);
    echo.input("a", screen("xs"), 100);
    expect(echo.shown()).toBeUndefined();
    const next = { id: "prompt 2" };
    echo.input("a", screen("", next), 200);
    expect(echo.shown()).toBe("a");
  });

  it("drops predictions without counting a miss when the prompt goes away", () => {
    const { echo, misses } = engine();
    echo.input("l", screen(""), 0);
    echo.observe(undefined, 50);
    expect(echo.shown()).toBeUndefined();
    echo.input("s", screen(""), 60);
    expect(echo.shown()).toBe("s");
    echo.reset();
    expect(echo.shown()).toBeUndefined();
    expect(misses()).toBe(0);
  });

  it("rolls back a keystroke the Host has not echoed in time, still learning its latency", () => {
    const { echo, misses, samples } = engine();
    echo.input("a", screen(""), 0);
    expect(echo.deadline()).toBe(1000);
    echo.expire(999);
    expect(echo.shown()).toBe("a");
    echo.expire(1000);
    expect(echo.shown()).toBeUndefined();
    expect(misses()).toBe(1);
    echo.observe(screen("a"), 1400);
    expect(samples).toEqual([1400]);
    echo.input("b", screen("a"), 1500);
    expect(echo.shown()).toBeUndefined();
    echo.input("b", screen("", { id: "prompt 2" }), 1600);
    // Three times the smoothed latency.
    expect(echo.deadline()).toBe(1600 + 4200);
  });

  it("keeps predictions through other keys, but drops them quietly when the line then differs", () => {
    const { echo, misses } = engine();
    echo.input("a", screen(""), 0);
    echo.input("\t", screen(""), 10);
    echo.input("b", screen(""), 20);
    expect(echo.shown()).toBe("a");
    echo.observe(screen("abc"), 60);
    expect(echo.shown()).toBeUndefined();
    expect(misses()).toBe(0);
    echo.input("d", screen("abc"), 70);
    expect(echo.shown()).toBe("abcd");
  });

  it("keeps predictions through what the app types, but drops them quietly when the line then differs", () => {
    const { echo, misses } = engine();
    echo.input("a", screen(""), 0);
    echo.other();
    echo.observe(screen("a"), 40);
    expect(echo.pending()).toBe(false);
    echo.input("b", screen("a"), 50);
    echo.other();
    echo.observe(screen("a --all"), 90);
    expect(echo.pending()).toBe(false);
    expect(misses()).toBe(0);
  });

  it("predicts only single printable ASCII keystrokes", () => {
    const { echo } = engine();
    for (const data of ["\r", "\x1b[A", "\x1b", "é", "ab", "\x03", "\x1b[200~x\x1b[201~"]) {
      echo.input(data, screen(""), 0);
      echo.observe(screen(""), 1);
      expect(echo.shown(), JSON.stringify(data)).toBeUndefined();
    }
  });

  it("predicts nothing at an unreadable line, while output is being written or past the row's end", () => {
    const { echo } = engine();
    echo.input("a", undefined, 0);
    expect(echo.shown()).toBeUndefined();
    echo.input("a", { ...screen(""), settled: false }, 0);
    expect(echo.shown()).toBeUndefined();
    echo.input("a", { ...screen(""), column: 79 }, 0);
    expect(echo.shown()).toBeUndefined();
  });

  it("in Auto shows predictions once echo latency reaches 50 ms and hides them again at 30 ms", () => {
    const { echo } = engine("auto");
    echo.input("a", screen(""), 0);
    expect(echo.shown()).toBeUndefined();
    echo.observe(screen("a"), 49);
    echo.input("b", screen("a"), 100);
    expect(echo.shown()).toBeUndefined();
    echo.observe(screen("ab"), 100 + 57);
    // (49 + 8 / 8) = 50
    expect(echo.latency()).toBe(50);
    echo.input("c", screen("ab"), 200);
    expect(echo.shown()).toBe("abc");
    echo.observe(screen("abc"), 200 + 34);
    // 50 - 16 / 8 = 48: still shown between the thresholds.
    echo.input("d", screen("abc"), 300);
    expect(echo.shown()).toBe("abcd");
    echo.observe(screen("abcd"), 310);
    for (let at = 1000; echo.latency()! > 30; at += 10) {
      echo.input("\x7f", screen("abcd"), at);
      echo.observe(screen("abc"), at + 1);
      echo.input("d", screen("abc"), at + 2);
      echo.observe(screen("abcd"), at + 3);
    }
    echo.input("e", screen("abcd"), 5000);
    expect(echo.shown()).toBeUndefined();
  });

  it("starts Auto from a latency measured before", () => {
    const { echo } = engine("auto", 120);
    echo.input("a", screen(""), 0);
    expect(echo.shown()).toBe("a");
  });
});

describe("Local echo cells", () => {
  it("draws the added characters after the cursor and a cursor after them", () => {
    expect(echoCells(screen("l"), "ls -")).toEqual({ cells: [{ column: 3, char: "s" }, { column: 4, char: " " }, { column: 5, char: "-" }], cursor: 6 });
  });

  it("blanks deleted characters and moves the cursor back", () => {
    expect(echoCells(screen("abc"), "a")).toEqual({
      cells: [{ column: 3, char: " " }, { column: 4, char: " " }, { column: 5, char: " " }], cursor: 3,
    });
    expect(echoCells(screen("abc"), "abX")).toEqual({ cells: [{ column: 4, char: "X" }], cursor: 5 });
  });

  it("never draws into the prompt, onto the next row or over wide characters", () => {
    expect(echoCells({ ...screen("ab"), rowStart: 3 }, "")).toBeUndefined();
    expect(echoCells({ ...screen("ab"), column: 79 }, "abc")).toBeUndefined();
    expect(echoCells(screen("日本"), "日")).toBeUndefined();
  });
});
