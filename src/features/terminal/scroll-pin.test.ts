import { Terminal } from "@xterm/xterm";
import { afterEach, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
import { SearchAddon } from "@xterm/addon-search";
import type { ShellIntegrationEvent } from "@/lib/ipc/terminal";
import { attachCommandMarks, type CommandMark, type CommandMarks } from "./command-marks";
import { attachScrollPin } from "./scroll-pin";

const terminals: Terminal[] = [];

afterEach(() => {
  terminals.splice(0).forEach((terminal) => terminal.dispose());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * jsdom lays nothing out; a measured 8×10 character lets the rendered Terminal
 * scroll its viewport, so a wheel goes the way it does in the app.
 */
function screen({ rows = 6, scrollback = 200 } = {}) {
  vi.stubGlobal("matchMedia", () => ({ addListener() {}, removeListener() {} }));
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(32 * 8);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(10);
  const xterm = new Terminal({ cols: 20, rows, scrollback, allowProposedApi: true });
  terminals.push(xterm);
  xterm.open(document.body.appendChild(document.createElement("div")));
  const pin = attachScrollPin(xterm);
  const marks = attachCommandMarks(xterm);
  return { xterm, pin, marks };
}

const write = (xterm: Terminal, text: string) => new Promise<void>((resolve) => xterm.write(text, resolve));

/** Prints `count` numbered rows. */
const numbered = (count: number, from = 1) => Array.from({ length: count }, (_, i) => `${from + i}\r\n`).join("");

const prompt = "\x1b]6973;prompt\x07$ \x1b]6973;input\x07";

async function chunk(xterm: Terminal, marks: CommandMarks, text: string, events: ShellIntegrationEvent[]) {
  xterm.write(text);
  for (const event of events) marks.event(event);
  await write(xterm, "");
}

/** Runs `line` at a prompt, printing `count` numbered rows from `from`, and shows the next prompt. */
async function run(xterm: Terminal, marks: CommandMarks, line: string, count: number, from: number) {
  await chunk(xterm, marks, prompt, [{ type: "promptStart", promptId: 1 }]);
  await chunk(xterm, marks, `${line}\r\n\x1b]6973;start;1;${line}\x07`, [{ type: "commandStart", commandLine: line, trusted: true }]);
  await chunk(xterm, marks, `${numbered(count, from)}\x1b]6973;end;0\x07`, [{ type: "commandEnd", exitCode: 0 }]);
}

/** Two commands, then the shell waits at its next prompt. */
async function twoCommands(xterm: Terminal, marks: CommandMarks) {
  await run(xterm, marks, "seq 30", 30, 1);
  await run(xterm, marks, "seq 20", 20, 100);
  await chunk(xterm, marks, prompt, [{ type: "promptStart", promptId: 2 }]);
}

/** The user turns the mouse wheel over the Terminal by `lines` rows (negative is up). */
function userScroll(xterm: Terminal, lines: number) {
  const scrollable = xterm.element!.querySelector(".xterm-scrollable-element")!;
  const before = xterm.buffer.active.viewportY;
  // A wheel notch moves a fixed number of pixels; turn until the view has moved `lines` rows or stops.
  for (let turned = 0; turned < 1000; turned++) {
    const moved = xterm.buffer.active.viewportY - before;
    if (moved === lines) return;
    const viewportY = xterm.buffer.active.viewportY;
    scrollable.dispatchEvent(new WheelEvent("wheel", { deltaY: Math.sign(lines - moved) * 10, deltaMode: 0, bubbles: true, cancelable: true }));
    if (xterm.buffer.active.viewportY === viewportY) return;
  }
}

/** The text of the Terminal's top visible row. */
const topRow = (xterm: Terminal) =>
  xterm.buffer.active.getLine(xterm.buffer.active.viewportY)?.translateToString(true);

const atBottom = (xterm: Terminal) => xterm.buffer.active.viewportY === xterm.buffer.active.baseY;

it("keeps the rows the user scrolled up to on screen while new output arrives, and says there is new output", async () => {
  const { xterm, pin } = screen();
  await write(xterm, numbered(40));
  expect(pin.view()).toEqual({ away: false, newOutput: false });

  userScroll(xterm, -10);
  const top = topRow(xterm);
  expect(pin.pinned).toBe(false);
  expect(pin.view()).toEqual({ away: true, newOutput: false });

  await write(xterm, numbered(20, 41));
  expect(topRow(xterm)).toBe(top);
  expect(pin.view()).toEqual({ away: true, newOutput: true });
});

it("follows the output again once the user scrolls back to the bottom", async () => {
  const { xterm, pin } = screen();
  await write(xterm, numbered(40));
  userScroll(xterm, -10);
  await write(xterm, numbered(5, 41));
  userScroll(xterm, 100);
  expect(pin.pinned).toBe(true);
  expect(pin.view()).toEqual({ away: false, newOutput: false });

  await write(xterm, numbered(20, 46));
  expect(atBottom(xterm)).toBe(true);
  expect(topRow(xterm)).toBe("61");
});

it("goes back to the bottom and follows the output from the button", async () => {
  const { xterm, pin } = screen();
  await write(xterm, numbered(40));
  userScroll(xterm, -10);
  await write(xterm, numbered(5, 41));
  const changes = vi.fn();
  pin.onChange(changes);

  pin.toBottom();
  expect(atBottom(xterm)).toBe(true);
  expect(pin.pinned).toBe(true);
  expect(pin.view()).toEqual({ away: false, newOutput: false });
  expect(changes).toHaveBeenCalled();

  await write(xterm, numbered(20, 46));
  expect(atBottom(xterm)).toBe(true);
});

it("leaves a pinned Terminal pinned through command jumps: output stays off a jump away from the bottom, and follows once a jump is back", async () => {
  const { xterm, pin, marks } = screen();
  await twoCommands(xterm, marks);

  marks.jump("previous");
  expect(topRow(xterm)).toBe("$ seq 20");
  expect(pin.pinned).toBe(true);
  expect(pin.view().away).toBe(true);
  await write(xterm, "typed\r\n");
  expect(topRow(xterm)).toBe("$ seq 20");

  marks.jump("next");
  expect(atBottom(xterm)).toBe(true);
  expect(pin.pinned).toBe(true);
  await write(xterm, numbered(10, 200));
  expect(atBottom(xterm)).toBe(true);
});

it("does not pin an unpinned Terminal when a jump, the Command outline, find or a fold lands on the bottom", async () => {
  const { xterm, pin, marks } = screen();
  await twoCommands(xterm, marks);
  const search = new SearchAddon();
  xterm.loadAddon(search);
  const [first] = marks.commands() as CommandMark[];

  userScroll(xterm, -5);
  marks.jump("next");
  expect(atBottom(xterm)).toBe(true);
  expect(pin.pinned).toBe(false);

  marks.reveal(first!);
  xterm.scrollToBottom();
  marks.fold(first!);
  expect(atBottom(xterm)).toBe(true);
  search.findNext("119");
  search.findPrevious("$ ");
  expect(pin.pinned).toBe(false);

  xterm.scrollToBottom();
  const top = topRow(xterm);
  await write(xterm, numbered(10, 200));
  expect(topRow(xterm)).toBe(top);
  expect(pin.view()).toEqual({ away: true, newOutput: true });
});

it("pins the Terminal when the user types or pastes into it", async () => {
  const { xterm, pin } = screen();
  await write(xterm, numbered(40));
  userScroll(xterm, -10);
  xterm.input("l");
  expect(atBottom(xterm)).toBe(true);
  expect(pin.pinned).toBe(true);

  userScroll(xterm, -10);
  xterm.scrollToBottom();
  xterm.paste("ls");
  expect(pin.pinned).toBe(true);
  await write(xterm, numbered(10, 41));
  expect(atBottom(xterm)).toBe(true);
});

it("shows no button while a full-screen program has the alternate screen, and keeps the view of the history for after it", async () => {
  const { xterm, pin } = screen();
  await write(xterm, numbered(40));
  userScroll(xterm, -10);
  const top = topRow(xterm);

  await write(xterm, "\x1b[?1049h");
  expect(pin.view().away).toBe(false);
  await write(xterm, numbered(20, 300));
  await write(xterm, "\x1b[?1049l");
  expect(pin.view().away).toBe(true);
  expect(topRow(xterm)).toBe(top);
});

/** A program redraws the screen in one synchronized output block; `during` runs while the block is open. */
async function redraw(xterm: Terminal, rows: string, during = () => {}) {
  await write(xterm, `\x1b[?2026h\x1b[H\x1b[2J${rows}`);
  during();
  await write(xterm, `${rows}\x1b[?2026l`);
}

it("shows the bottom after a synchronized redraw of a pinned Terminal, even if the view moved off it meanwhile", async () => {
  const { xterm, pin } = screen();
  await write(xterm, numbered(40));
  // The view moves without the user while the screen is not drawn (the scroll area catching up).
  await redraw(xterm, numbered(10, 100), () => xterm.scrollLines(-8));
  expect(pin.pinned).toBe(true);
  expect(atBottom(xterm)).toBe(true);
  expect(pin.view()).toEqual({ away: false, newOutput: false });

  await write(xterm, numbered(10, 200));
  expect(atBottom(xterm)).toBe(true);
});

it("finishes the correction when a block ends inside a longer write", async () => {
  const { xterm } = screen();
  await write(xterm, numbered(40));
  await write(xterm, "\x1b[?2026h");
  xterm.scrollLines(-8);
  await write(xterm, `${numbered(3, 100)}\x1b[?2026lafter`);
  expect(atBottom(xterm)).toBe(true);
});

it("keeps the user's place through a synchronized redraw when the user scrolled up", async () => {
  const { xterm, pin } = screen();
  await write(xterm, numbered(40));
  userScroll(xterm, -10);
  const top = topRow(xterm);
  await redraw(xterm, numbered(10, 100));
  expect(pin.pinned).toBe(false);
  expect(topRow(xterm)).toBe(top);
});

it("keeps the user's place when a block ends that was never opened", async () => {
  const { xterm } = screen();
  await write(xterm, numbered(40));
  xterm.scrollLines(-8);
  const top = topRow(xterm);
  await write(xterm, "\x1b[?2026l");
  expect(topRow(xterm)).toBe(top);
});

it("keeps following, or keeps the user's place, when the Terminal changes size", async () => {
  const { xterm, pin } = screen();
  await write(xterm, numbered(40).replaceAll("\r\n", " long enough to wrap\r\n"));
  xterm.resize(12, 8);
  await write(xterm, numbered(5, 41));
  expect(atBottom(xterm)).toBe(true);

  userScroll(xterm, -10);
  xterm.resize(20, 6);
  expect(pin.pinned).toBe(false);
  const top = topRow(xterm);
  await write(xterm, numbered(5, 46));
  expect(topRow(xterm)).toBe(top);
});

it("holds the view still while frozen, even at the bottom and through a redraw, and leaves the pin to the caller", async () => {
  const { xterm, pin } = screen({ scrollback: 30 });
  await write(xterm, numbered(20));
  const release = pin.freeze();
  const top = topRow(xterm);
  await write(xterm, numbered(5, 21));
  expect(topRow(xterm)).toBe(top);
  await redraw(xterm, numbered(3, 26));
  expect(topRow(xterm)).toBe(top);
  // The history is full: the rows on screen stay put as the oldest rows go.
  await write(xterm, numbered(20, 29));
  expect(topRow(xterm)).toBe(top);

  release();
  await write(xterm, numbered(2, 49));
  expect(topRow(xterm)).toBe(top);
  pin.toBottom();
  expect(atBottom(xterm)).toBe(true);
  await write(xterm, numbered(2, 51));
  expect(atBottom(xterm)).toBe(true);
});
