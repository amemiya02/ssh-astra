import { Terminal } from "@xterm/xterm";
import { afterEach, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
import type { ShellIntegrationEvent } from "@/lib/ipc/terminal";
import { attachCommandMarks, type CommandMarks } from "./command-marks";
import { screenText } from "./screen-text";

const terminals: Terminal[] = [];

afterEach(() => {
  terminals.splice(0).forEach((terminal) => terminal.dispose());
});

function terminal(cols = 10, rows = 4) {
  const xterm = new Terminal({ cols, rows, scrollback: 100, allowProposedApi: true });
  terminals.push(xterm);
  return xterm;
}

const write = (xterm: Terminal, text: string) => new Promise<void>((resolve) => xterm.write(text, resolve));

const prompt = "\x1b]6973;prompt\x07$ \x1b]6973;input\x07";
const start = (line: string) => `\x1b]6973;start;1;${encodeURIComponent(line)}\x07`;
const end = (code: number) => `\x1b]6973;end;${code}\x07`;

async function chunk(xterm: Terminal, marks: CommandMarks, text: string, events: ShellIntegrationEvent[]) {
  xterm.write(text);
  for (const event of events) marks.event(event);
  await write(xterm, "");
}

async function run(xterm: Terminal, marks: CommandMarks, line: string, output: string) {
  await chunk(xterm, marks, prompt, [{ type: "promptStart", promptId: 1 }]);
  await chunk(xterm, marks, `${line}\r\n${start(line)}${output}${end(0)}`, [
    { type: "commandStart", commandLine: line, trusted: true },
    { type: "commandEnd", exitCode: 0 },
  ]);
}

it("joins soft-wrapped rows into their lines and drops trailing blanks, keeping blanks inside a line", async () => {
  const xterm = terminal();
  await write(xterm, "abcdefghijklmno\r\nx   \t\r\n\r\nabcdefgh  ij\r\nlast  ");

  expect(screenText(xterm)).toBe("abcdefghijklmno\nx\n\nabcdefgh  ij\nlast\n");
});

it("includes the screen history scrolled out of view", async () => {
  const xterm = terminal(10, 2);
  await write(xterm, "1\r\n2\r\n3\r\n4\r\n5");

  expect(xterm.buffer.normal.viewportY).toBeGreaterThan(0);
  expect(screenText(xterm)).toBe("1\n2\n3\n4\n5\n");
});

it("is empty for an empty screen", () => {
  expect(screenText(terminal())).toBe("");
});

it("saves a folded command's output in full, not its folded row", async () => {
  const xterm = terminal(20, 4);
  const marks = attachCommandMarks(xterm);
  await run(xterm, marks, "seq 4", "1\r\n2\r\n3\r\n4\r\n");
  await run(xterm, marks, "echo hi", "hi\r\n");
  await chunk(xterm, marks, prompt, [{ type: "promptStart", promptId: 2 }]);
  const [seq] = marks.commands();

  expect(marks.fold(seq!)).toBe(true);
  expect(marks.screenText()).toBe("$ seq 4\n1\n2\n3\n4\n$ echo hi\nhi\n$\n");
  // Reading leaves the fold as it was.
  expect(marks.folded(seq!)).toMatchObject({ rows: 4 });
});

it("adds a full-screen program's screen after the screen history it covers", async () => {
  const xterm = terminal(10, 3);
  await write(xterm, "$ vim\r\n");
  await write(xterm, "\x1b[?1049h\x1b[H~ file\x1b[3;1H-- INSERT");

  expect(xterm.buffer.active.type).toBe("alternate");
  expect(screenText(xterm)).toBe("$ vim\n\n~ file\n\n-- INSERT\n");
});
