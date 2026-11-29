import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ShellIntegrationEvent } from "@/lib/ipc/terminal";
import type { CommandMarkColors } from "./command-decorations";
import { attachCommandMarks, type CommandMarks } from "./command-marks";
import { attachCommandRange } from "./command-range";

const colors: CommandMarkColors = { running: "#2050e0", success: "#109040", failure: "#d02020", interrupted: "#707070" };
const rows = 12;
/** Every row is this many pixels tall on the stubbed screen. */
const rowHeight = 10;
const terminals: Terminal[] = [];

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ addListener() {}, removeListener() {} }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

afterEach(() => {
  terminals.splice(0).forEach((terminal) => terminal.dispose());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * jsdom lays nothing out, so the screen reports a fixed size: `rows` rows of
 * `rowHeight` pixels from the top of the page. A rendered Terminal does not
 * scroll without layout, so a scrolling test leaves it unrendered and hands
 * `surface` to the range line as its parent.
 */
function screen({ rendered = true } = {}) {
  const xterm = new Terminal({ cols: 30, rows, scrollback: 2000, allowProposedApi: true });
  terminals.push(xterm);
  const container = document.body.appendChild(document.createElement("div"));
  if (rendered) xterm.open(container);
  const surface = rendered ? container.querySelector<HTMLElement>(".xterm-screen")! : container;
  vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(
    { top: 0, left: 0, right: 300, bottom: rows * rowHeight, width: 300, height: rows * rowHeight, x: 0, y: 0, toJSON() {} },
  );
  const marks = attachCommandMarks(xterm);
  return { xterm, marks, container, surface };
}

const write = (xterm: Terminal, text: string) => new Promise<void>((resolve) => xterm.write(text, resolve));

async function chunk(xterm: Terminal, marks: CommandMarks, text: string, events: ShellIntegrationEvent[]) {
  xterm.write(text);
  for (const event of events) marks.event(event);
  await write(xterm, "");
}

async function begin(xterm: Terminal, marks: CommandMarks, line: string) {
  await chunk(xterm, marks, "\x1b]6973;prompt\x07$ \x1b]6973;input\x07", [{ type: "promptStart", promptId: 1 }]);
  await chunk(xterm, marks, `${line}\r\n\x1b]6973;start;1;${line}\x07`, [{ type: "commandStart", commandLine: line, trusted: true }]);
}

/** Runs `line` and prints `lines` rows of output, ending with `code`. */
async function run(xterm: Terminal, marks: CommandMarks, line: string, lines: number, code = 0) {
  await begin(xterm, marks, line);
  const output = Array.from({ length: lines }, (_, i) => `${i + 1}\r\n`).join("");
  await chunk(xterm, marks, `${output}\x1b]6973;end;${code}\x07`, [{ type: "commandEnd", exitCode: code }]);
}

/** Moves the pointer to the middle of a Terminal row. */
const point = (surface: HTMLElement, row: number) =>
  surface.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 50, clientY: row * rowHeight + rowHeight / 2 }));

/** The rows the range line covers on the screen, and its colour; null when none is drawn. */
const drawn = (container: HTMLElement) => {
  const element = container.querySelector<HTMLElement>(".terminal-command-range");
  if (!element || element.hidden) return null;
  const top = parseFloat(element.style.top) / rowHeight;
  const height = parseFloat(element.style.height) / rowHeight;
  return { rows: [top, top + height - 1], color: element.style.getPropertyValue("--command-mark-color") };
};

it("marks the rows of the command under the pointer, from its prompt to its last line of output, and goes away once the pointer leaves", async () => {
  const { xterm, marks, container, surface } = screen();
  attachCommandRange(xterm, marks, { colors, enabled: true });
  await run(xterm, marks, "seq 3", 3);
  await run(xterm, marks, "false", 1, 1);

  point(surface, 2);
  await vi.waitFor(() => expect(drawn(container)).toEqual({ rows: [0, 3], color: colors.success }));

  point(surface, 5);
  await vi.waitFor(() => expect(drawn(container)).toEqual({ rows: [4, 5], color: colors.failure }));

  surface.dispatchEvent(new MouseEvent("mouseleave"));
  await vi.waitFor(() => expect(drawn(container)).toBeNull());
});

it("clips a command taller than the Terminal to the rows in view, and draws nothing for a very long one", async () => {
  const { xterm, marks, container, surface } = screen({ rendered: false });
  attachCommandRange(xterm, marks, { colors, enabled: true, parent: surface });
  await run(xterm, marks, "seq 30", 30);
  await run(xterm, marks, "seq 600", 600);
  await run(xterm, marks, "true", 0);

  xterm.scrollToLine(5);
  point(surface, 3);
  await vi.waitFor(() => expect(drawn(container)).toEqual({ rows: [0, 11], color: colors.success }));

  xterm.scrollToLine(25);
  await vi.waitFor(() => expect(drawn(container)).toEqual({ rows: [0, 5], color: colors.success }));

  xterm.scrollToLine(300);
  await vi.waitFor(() => expect(drawn(container)).toBeNull());

  xterm.scrollToBottom();
  point(surface, rows - 2);
  await vi.waitFor(() => expect(drawn(container)).toEqual({ rows: [rows - 2, rows - 2], color: colors.success }));
});

it("grows with a running command's output", async () => {
  const { xterm, marks, container, surface } = screen();
  attachCommandRange(xterm, marks, { colors, enabled: true });
  await begin(xterm, marks, "tail -f log");
  await write(xterm, "a\r\nb");

  point(surface, 1);
  await vi.waitFor(() => expect(drawn(container)).toEqual({ rows: [0, 2], color: colors.running }));

  await write(xterm, "\r\nc\r\nd");
  await vi.waitFor(() => expect(drawn(container)).toEqual({ rows: [0, 4], color: colors.running }));
});

it("draws nothing while a full-screen program has the alternate screen, or once turned off", async () => {
  const { xterm, marks, container, surface } = screen();
  const range = attachCommandRange(xterm, marks, { colors, enabled: true });
  await run(xterm, marks, "seq 3", 3);
  point(surface, 1);
  await vi.waitFor(() => expect(drawn(container)).not.toBeNull());

  await write(xterm, "\x1b[?1049h");
  await vi.waitFor(() => expect(drawn(container)).toBeNull());
  await write(xterm, "\x1b[?1049l");
  await vi.waitFor(() => expect(drawn(container)).not.toBeNull());

  range.update({ colors, enabled: false });
  await vi.waitFor(() => expect(drawn(container)).toBeNull());
  point(surface, 2);
  await new Promise((resolve) => requestAnimationFrame(resolve));
  expect(drawn(container)).toBeNull();
});
