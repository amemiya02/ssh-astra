import { Terminal } from "@xterm/xterm";
import { afterEach, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
import type { ShellIntegrationEvent } from "@/lib/ipc/terminal";
import { attachCommandMarks, type CommandMarks } from "./command-marks";
import { attachStickyCommand } from "./sticky-command";

const terminals: Terminal[] = [];

afterEach(() => {
  terminals.splice(0).forEach((terminal) => terminal.dispose());
  document.body.replaceChildren();
});

/** Scrolling needs layout, which jsdom lacks, so the Terminal stays unrendered and the pinned rows go to `container`. */
function screen() {
  const xterm = new Terminal({ cols: 30, rows: 12, scrollback: 200, allowProposedApi: true });
  terminals.push(xterm);
  const container = document.body.appendChild(document.createElement("div"));
  const marks = attachCommandMarks(xterm);
  return { xterm, marks, container };
}

const write = (xterm: Terminal, text: string) => new Promise<void>((resolve) => xterm.write(text, resolve));

async function chunk(xterm: Terminal, marks: CommandMarks, text: string, events: ShellIntegrationEvent[]) {
  xterm.write(text);
  for (const event of events) marks.event(event);
  await write(xterm, "");
}

/** Runs `line` at a `prompt` (which may span rows) and prints `lines` rows of output. */
async function run(xterm: Terminal, marks: CommandMarks, line: string, lines: number, prompt = "$ ") {
  await chunk(xterm, marks, `\x1b]6973;prompt\x07${prompt}\x1b]6973;input\x07`, [{ type: "promptStart", promptId: 1 }]);
  await chunk(xterm, marks, `${line}\r\n\x1b]6973;start;1;${line}\x07`, [{ type: "commandStart", commandLine: line, trusted: true }]);
  const output = Array.from({ length: lines }, (_, i) => `${i + 1}\r\n`).join("");
  await chunk(xterm, marks, `${output}\x1b]6973;end;0\x07`, [{ type: "commandEnd", exitCode: 0 }]);
}

async function prompt(xterm: Terminal, marks: CommandMarks) {
  await chunk(xterm, marks, "\x1b]6973;prompt\x07$ \x1b]6973;input\x07", [{ type: "promptStart", promptId: 1 }]);
}

/** The rows the pinned command shows, or null when none is shown. */
const pinned = (container: HTMLElement) => {
  const element = container.querySelector<HTMLElement>(".terminal-sticky-command");
  if (!element || element.hidden) return null;
  return [...element.querySelectorAll(".terminal-sticky-command-row")].map((row) => row.textContent);
};

const options = (container: HTMLElement) => ({ enabled: true, excluded: [], label: "Go to command", parent: container });

it("pins a long command's line at the top while its output fills the top row, and drops it once scrolled out", async () => {
  const { xterm, marks, container } = screen();
  attachStickyCommand(xterm, marks, options(container));
  await run(xterm, marks, "seq 40", 40);
  await run(xterm, marks, "seq 15", 15);
  await prompt(xterm, marks);
  const second = marks.commands()[1]!.line;

  xterm.scrollToTop();
  await vi.waitFor(() => expect(pinned(container)).toBeNull());

  xterm.scrollToLine(10);
  await vi.waitFor(() => expect(pinned(container)).toEqual(["$ seq 40"]));

  xterm.scrollToLine(second);
  await vi.waitFor(() => expect(pinned(container)).toBeNull());

  xterm.scrollToBottom();
  await vi.waitFor(() => expect(pinned(container)).toEqual(["$ seq 15"]));
});

it("pins nothing while a full-screen program has the alternate screen", async () => {
  const { xterm, marks, container } = screen();
  attachStickyCommand(xterm, marks, options(container));
  await run(xterm, marks, "seq 40", 40);
  await prompt(xterm, marks);
  xterm.scrollToLine(10);
  await vi.waitFor(() => expect(pinned(container)).toEqual(["$ seq 40"]));

  await write(xterm, "\x1b[?1049h");
  await vi.waitFor(() => expect(pinned(container)).toBeNull());
});

it("pins a long prompt's first rows, at most five and at most four tenths of the Terminal", async () => {
  const { xterm, marks, container } = screen();
  attachStickyCommand(xterm, marks, options(container));
  await run(xterm, marks, "seq 40", 40, "a\r\nb\r\nc\r\nd\r\ne\r\nf\r\n$ ");
  await prompt(xterm, marks);
  xterm.scrollToLine(20);
  await vi.waitFor(() => expect(pinned(container)).toEqual(["a", "b", "c", "d"]));

  xterm.resize(30, 20);
  xterm.scrollToLine(20);
  await vi.waitFor(() => expect(pinned(container)).toEqual(["a", "b", "c", "d", "e"]));
});

it("leaves out commands by name, and goes back to the pinned command on a click", async () => {
  const { xterm, marks, container } = screen();
  const onClick = vi.fn();
  const sticky = attachStickyCommand(xterm, marks, { ...options(container), excluded: ["seq"], onClick });
  await run(xterm, marks, "LC_ALL=C /usr/bin/seq 40", 40);
  await prompt(xterm, marks);
  xterm.scrollToLine(10);
  await write(xterm, "");
  await new Promise((resolve) => requestAnimationFrame(resolve));
  expect(pinned(container)).toBeNull();

  sticky.update({ enabled: true, excluded: ["less"] });
  await vi.waitFor(() => expect(pinned(container)).toEqual(["$ LC_ALL=C /usr/bin/seq 40"]));
  container.querySelector<HTMLElement>(".terminal-sticky-command")!.click();
  expect(onClick).toHaveBeenCalledWith(expect.objectContaining({ commandLine: "LC_ALL=C /usr/bin/seq 40" }));

  sticky.update({ enabled: false, excluded: [] });
  await vi.waitFor(() => expect(pinned(container)).toBeNull());
});
