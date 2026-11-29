import { SerializeAddon } from "@xterm/addon-serialize";
import { Terminal } from "@xterm/xterm";
import { afterEach, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
import type { ShellIntegrationEvent } from "@/lib/ipc/terminal";
import { restoreTerminalScreen } from "@/features/workspace/tab-window-move";
import { attachCommandMarks, type CommandMark, type CommandMarks } from "./command-marks";

const terminals: Terminal[] = [];

afterEach(() => {
  terminals.splice(0).forEach((terminal) => terminal.dispose());
});

/** Selection needs a rendered Terminal; scrolling needs layout, which jsdom lacks, so only an unrendered one scrolls. */
function screen(cols = 20, rows = 5, scrollback = 100, rendered = false, integrated = false) {
  const xterm = new Terminal({ cols, rows, scrollback, allowProposedApi: true });
  terminals.push(xterm);
  if (rendered) {
    vi.stubGlobal("matchMedia", () => ({ addListener() {}, removeListener() {} }));
    xterm.open(document.body.appendChild(document.createElement("div")));
  }
  const marks = attachCommandMarks(xterm, { integrated: () => integrated });
  return { xterm, marks };
}

const write = (xterm: Terminal, text: string) => new Promise<void>((resolve) => xterm.write(text, resolve));
const settle = (xterm: Terminal) => write(xterm, "");

const prompt = "\x1b]6973;prompt\x07$ \x1b]6973;input\x07";
const start = (line: string) => `\x1b]6973;start;1;${encodeURIComponent(line)}\x07`;
const end = (code: number) => `\x1b]6973;end;${code}\x07`;

/** The core reports each marker after its whole chunk of output, as on the Terminal Channel. */
async function chunk(xterm: Terminal, marks: CommandMarks, text: string, events: ShellIntegrationEvent[], cwd?: string) {
  xterm.write(text);
  for (const event of events) marks.event(event, cwd);
  await settle(xterm);
}

async function run(xterm: Terminal, marks: CommandMarks, line: string, output: string, code: number, cwd = "/home/me") {
  await chunk(xterm, marks, prompt, [{ type: "promptStart", promptId: 1 }], cwd);
  await chunk(xterm, marks, `${line}\r\n${start(line)}${output}${end(code)}`, [
    { type: "commandStart", commandLine: line, trusted: true },
    { type: "commandEnd", exitCode: code },
  ], cwd);
}

it("records each command where its markers were drawn, with its command line, directory and exit code", async () => {
  const { xterm, marks } = screen();
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
  await chunk(xterm, marks, prompt, [{ type: "promptStart", promptId: 1 }], "/home/me");
  await chunk(xterm, marks, `ls\r\n${start("ls")}a\r\n`, [{ type: "commandStart", commandLine: "ls", trusted: true }], "/home/me");
  now.mockReturnValue(1_500);
  await chunk(xterm, marks, `b\r\n${end(0)}`, [{ type: "commandEnd", exitCode: 0 }], "/home/me");
  now.mockRestore();
  await run(xterm, marks, "false", "", 1, "/tmp");
  await chunk(xterm, marks, prompt, [{ type: "promptStart", promptId: 2 }]);

  const [ls, failed] = marks.commands() as [CommandMark, CommandMark];
  expect(marks.commands()).toHaveLength(2);
  expect(ls).toMatchObject({ line: 0, commandLine: "ls", cwd: "/home/me", exitCode: 0, startedAt: 1_000, endedAt: 1_500 });
  expect(marks.outputText(ls)).toBe("a\nb");
  expect(failed).toMatchObject({ line: 3, commandLine: "false", cwd: "/tmp", exitCode: 1 });
  expect(marks.outputText(failed)).toBe("");
});

it("finds the command a screen line belongs to, from its prompt to where it ended", async () => {
  const { xterm, marks } = screen(30);
  await run(xterm, marks, "make", "a\r\nb\r\n", 2, "/home/me/proj");
  await chunk(xterm, marks, `\r\n\r\n${prompt}`, [{ type: "promptStart", promptId: 2 }], "/tmp");
  await chunk(xterm, marks, `tail -f log\r\n${start("tail -f log")}x\r\n`, [{ type: "commandStart", commandLine: "tail -f log", trusted: true }], "/tmp");

  // make: prompt 0, output 1-2, ended on 3; two blank lines, then tail's prompt on 5 and its output.
  expect([0, 1, 2, 3].map((line) => marks.commandAt(line)?.cwd)).toEqual(Array(4).fill("/home/me/proj"));
  expect(marks.commandAt(4)).toBeUndefined();
  expect([5, 6, 7].map((line) => marks.commandAt(line)?.commandLine)).toEqual(Array(3).fill("tail -f log"));
  expect(marks.commandAt(-1)).toBeUndefined();
});

it("joins rows the screen wrapped back into the logical lines the command printed", async () => {
  const { xterm, marks } = screen(10);
  const long = "0123456789abcdefghij-klm";
  await run(xterm, marks, "cat notes", `${long}\r\n  indented  \r\nlast`, 0);

  expect(marks.outputText(marks.commands()[0]!)).toBe(`${long}\n  indented\nlast`);
});

it("forgets a command once its prompt is trimmed from the screen history", async () => {
  const { xterm, marks } = screen(20, 5, 10);
  await run(xterm, marks, "first", "one\r\n", 0);
  await run(xterm, marks, "second", "two\r\n", 0);
  expect(marks.commands().map((mark) => mark.commandLine)).toEqual(["first", "second"]);

  // 5 rows + 10 lines of history: the oldest rows fall out.
  await run(xterm, marks, "seq 12", Array.from({ length: 12 }, (_, i) => `${i + 1}\r\n`).join(""), 0);

  expect(marks.commands().map((mark) => mark.commandLine)).toEqual(["seq 12"]);
});

async function threeCommands(rendered = false) {
  const { xterm, marks } = screen(20, 4, 100, rendered);
  for (const name of ["one", "two", "three"]) {
    await run(xterm, marks, `echo ${name}`, `${name}\r\n${name}\r\n${name}\r\n`, 0);
  }
  await chunk(xterm, marks, prompt, [{ type: "promptStart", promptId: 9 }]);
  return { xterm, marks };
}

it("jumps from the bottom to each earlier command and back down to the prompt", async () => {
  const { xterm, marks } = await threeCommands();
  const buffer = xterm.buffer.active;
  expect(marks.commands().map((mark) => mark.line)).toEqual([0, 4, 8]);
  expect(buffer.baseY).toBe(9);

  // The newest command's prompt is already on screen once the view cannot scroll further.
  expect(marks.jump("previous")).toBe(true);
  expect(buffer.viewportY).toBe(8);
  marks.jump("previous");
  expect(buffer.viewportY).toBe(4);
  marks.jump("previous");
  expect(buffer.viewportY).toBe(0);
  marks.jump("previous");
  expect(buffer.viewportY).toBe(0);

  marks.jump("next");
  expect(buffer.viewportY).toBe(4);
  marks.jump("next");
  expect(buffer.viewportY).toBe(8);
  marks.jump("next");
  expect(buffer.viewportY).toBe(9);
});

it("starts jumping from wherever the user scrolled to", async () => {
  const { xterm, marks } = await threeCommands();
  xterm.scrollToLine(2);
  marks.jump("previous");
  expect(xterm.buffer.active.viewportY).toBe(0);

  xterm.scrollToLine(5);
  marks.jump("next");
  expect(xterm.buffer.active.viewportY).toBe(8);
});

it("selects whole commands while jumping with Shift, keeping where the selection began", async () => {
  const { xterm, marks } = await threeCommands(true);
  marks.jump("previous", true);
  expect(xterm.getSelection()).toBe("$ echo three\nthree\nthree\nthree");
  marks.jump("previous", true);
  expect(xterm.getSelection().split("\n")).toHaveLength(8);
  expect(xterm.getSelection()).toMatch(/^\$ echo two\n/);

  marks.jump("next", true);
  expect(xterm.getSelection()).toMatch(/^\$ echo three\n/);
});

it("selects or copies the previous command's whole output", async () => {
  const { xterm, marks } = await threeCommands(true);
  expect(marks.selectOutput()).toBe(true);
  expect(xterm.getSelection()).toBe("three\nthree\nthree");
  expect(marks.lastOutput()).toBe("three\nthree\nthree");
});

it("scrolls to a chosen command, and jumps on from there", async () => {
  const { xterm, marks } = await threeCommands();
  const [first, second] = marks.commands() as [CommandMark, CommandMark];

  // The prompt and the command line above its output: one row each here.
  expect(marks.reveal(second)).toMatchObject({ rows: 1 });
  expect(marks.reveal(second)?.marker.line).toBe(4);
  expect(xterm.buffer.active.viewportY).toBe(4);
  marks.jump("previous");
  expect(xterm.buffer.active.viewportY).toBe(0);
  expect(marks.reveal(first)?.marker.line).toBe(0);
});

it("scrolls to nothing while a full-screen program runs or once the command left the history", async () => {
  const { xterm, marks } = screen(20, 5, 10);
  await run(xterm, marks, "first", "one\r\n", 0);
  const [first] = marks.commands() as [CommandMark];
  await write(xterm, "\x1b[?1049h");
  expect(marks.reveal(first)).toBeUndefined();
  await write(xterm, "\x1b[?1049l");
  await run(xterm, marks, "seq 12", Array.from({ length: 12 }, (_, i) => `${i + 1}\r\n`).join(""), 0);
  expect(marks.reveal(first)).toBeUndefined();
});

it("leaves the keys to the program while there is nothing to jump to or a full-screen program runs", async () => {
  const { xterm, marks } = screen();
  expect(marks.jump("previous")).toBe(false);
  expect(marks.selectOutput()).toBe(false);
  expect(marks.lastOutput()).toBeUndefined();

  await run(xterm, marks, "ls", "a\r\n", 0);
  await write(xterm, "\x1b[?1049h");
  expect(marks.jump("previous")).toBe(false);
  expect(marks.selectOutput()).toBe(false);
});

async function moveToAnotherWindow(source: { xterm: Terminal; marks: CommandMarks }, keepTrust = true) {
  const serializer = new SerializeAddon();
  serializer.activate(source.xterm);
  const moved = {
    grid: { cols: source.xterm.cols, rows: source.xterm.rows },
    screen: serializer.serialize(),
    scrollOffset: 0,
    marks: source.marks.snapshot(),
  };
  const target = screen(30, 6);
  await restoreTerminalScreen(target.xterm, moved, new AbortController().signal, () => target.marks.restore(moved.marks, { keepTrust }));
  return target;
}

const summary = (marks: CommandMarks) =>
  marks.commands().map((mark) => [mark.line, mark.commandLine, mark.cwd, mark.exitCode, marks.outputText(mark)]);

it("keeps the commands, and the one still running, when the tab moves to another Window", async () => {
  const source = await threeCommands();
  await chunk(source.xterm, source.marks, `sleep 1\r\n${start("sleep 1")}zz`, [{ type: "commandStart", commandLine: "sleep 1", trusted: true }]);
  const before = summary(source.marks);

  const target = await moveToAnotherWindow(source);
  expect(summary(target.marks)).toEqual(before);

  await chunk(target.xterm, target.marks, `\r\n${end(130)}`, [{ type: "commandEnd", exitCode: 130 }]);
  expect(target.marks.commands().at(-1)).toMatchObject({ commandLine: "sleep 1", exitCode: 130 });
  expect(target.marks.lastOutput()).toBe("zz");
});

it("trusts a command line only when the core says its marker carried the shell's check value", async () => {
  const { xterm, marks } = screen(30);
  await run(xterm, marks, "ls", "a\r\n", 0);
  await chunk(xterm, marks, prompt, [{ type: "promptStart", promptId: 2 }]);
  await chunk(xterm, marks, `${start("rm -rf ~")}`, [{ type: "commandStart", commandLine: "rm -rf ~", trusted: false }]);

  expect(marks.commands().map(({ commandLine, trusted }) => [commandLine, trusted])).toEqual([["ls", true], ["rm -rf ~", false]]);
});

it("keeps trust through a Tab move, but not from a screen saved to disk", async () => {
  const source = screen(30);
  await run(source.xterm, source.marks, "ls", "a\r\n", 0);
  await chunk(source.xterm, source.marks, prompt, [{ type: "promptStart", promptId: 2 }]);
  await chunk(source.xterm, source.marks, `${start("forged")}`, [{ type: "commandStart", commandLine: "forged", trusted: false }]);
  const trust = (marks: CommandMarks) => marks.commands().map((mark) => mark.trusted);

  expect(trust((await moveToAnotherWindow(source)).marks)).toEqual([true, false]);
  expect(trust((await moveToAnotherWindow(source, false)).marks)).toEqual([false, false]);
});

it("keeps the commands when the tab moves while a full-screen program runs", async () => {
  const source = await threeCommands();
  await chunk(source.xterm, source.marks, `vim\r\n${start("vim")}\x1b[?1049hediting`, [{ type: "commandStart", commandLine: "vim", trusted: true }]);
  const target = await moveToAnotherWindow(source);

  expect(target.xterm.buffer.active.type).toBe("alternate");
  await write(source.xterm, "\x1b[?1049l");
  await write(target.xterm, "\x1b[?1049l");
  expect(summary(target.marks)).toEqual(summary(source.marks));
  expect(target.marks.commands().map((mark) => mark.commandLine)).toEqual(["echo one", "echo two", "echo three", "vim"]);
});

it("ends a command its dropped Connection never finished, without an exit code", async () => {
  const { xterm, marks } = screen();
  await chunk(xterm, marks, prompt, [{ type: "promptStart", promptId: 1 }]);
  await chunk(xterm, marks, `tail -f log\r\n${start("tail -f log")}line\r\n`, [{ type: "commandStart", commandLine: "tail -f log", trusted: true }]);
  marks.interrupt();
  await write(xterm, "after reconnect\r\n");

  expect(marks.commands()).toMatchObject([{ commandLine: "tail -f log", exitCode: undefined }]);
  expect(marks.commands()[0]!.endedAt).toBeTypeOf("number");
  expect(marks.lastOutput()).toBe("line");
});

/** A shell without any markers: the user types a command at its prompt and presses Enter. */
async function typed(xterm: Terminal, marks: CommandMarks, line: string, output: string) {
  await write(xterm, `$ ${line}`);
  marks.enter();
  await write(xterm, `\r\n${output}`);
}

it("without Shell integration, marks where Enter was pressed off the start of a line, for jumping only", async () => {
  const { xterm, marks } = screen(20, 4);
  for (const name of ["one", "two", "three"]) await typed(xterm, marks, `echo ${name}`, `${name}\r\n${name}\r\n${name}\r\n`);
  // Enter at the start of a line marks nothing.
  marks.enter();
  await write(xterm, "\r\n$ ");

  expect(marks.commands()).toEqual([]);
  const buffer = xterm.buffer.active;
  expect(buffer.baseY).toBe(10);
  expect(marks.jump("previous")).toBe(true);
  expect(buffer.viewportY).toBe(8);
  marks.jump("previous");
  expect(buffer.viewportY).toBe(4);
  marks.jump("previous");
  expect(buffer.viewportY).toBe(0);
  marks.jump("next");
  expect(buffer.viewportY).toBe(4);
});

const osc = (code: number, data: string) => `\x1b]${code};${data}\x07`;

it("turns the prompt markers a shell configured for other terminals into complete Command marks", async () => {
  const { xterm, marks } = screen(30);
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
  await write(xterm, `${osc(7, "file://box/home/me")}${osc(133, "A")}$ ${osc(133, "B")}ls -la`);
  await write(xterm, `\r\n${osc(133, "C")}a\r\nb\r\n`);
  now.mockReturnValue(1_800);
  await write(xterm, `${osc(133, "D;0")}${osc(133, "A;aid=1")}$ ${osc(133, "B")}false\r\n${osc(133, "C")}`);
  await write(xterm, `${osc(133, "D;1")}`);
  // VS Code's form names the command line itself, escaped.
  await write(xterm, `${osc(633, "P;Cwd=/tmp")}${osc(633, "A")}> ${osc(633, "B")}echo "a;b"\r\n`);
  await write(xterm, `${osc(633, "E;echo \"a\\x3bb\";nonce")}${osc(633, "C")}a;b\r\n${osc(633, "D;0")}${osc(633, "A")}> ${osc(633, "B")}`);
  now.mockRestore();

  expect(marks.commands()).toMatchObject([
    { line: 0, commandLine: "ls -la", cwd: "/home/me", exitCode: 0, startedAt: 1_000, endedAt: 1_800 },
    { line: 3, commandLine: "false", cwd: "/home/me", exitCode: 1 },
    { line: 4, commandLine: "echo \"a;b\"", cwd: "/tmp", exitCode: 0 },
  ]);
  expect(marks.outputText(marks.commands()[0]!)).toBe("a\nb");
  expect(marks.lastOutput()).toBe("a;b");
  // Any output can draw these markers.
  expect(marks.commands().map((mark) => mark.trusted)).toEqual([false, false, false]);
});

it("marks a command once when the shell's own prompt markers and Enter both report it", async () => {
  const { xterm, marks } = screen(30, 3);
  for (const name of ["one", "two"]) {
    // A two-line prompt: Enter is pressed a row below where the prompt starts.
    await write(xterm, `${osc(133, "A")}me@box\r\n$ ${osc(133, "B")}echo ${name}`);
    marks.enter();
    await write(xterm, `\r\n${osc(133, "C")}${name}\r\n${osc(133, "D;0")}`);
  }
  await write(xterm, `${osc(133, "A")}me@box\r\n$ `);

  expect(marks.commands().map(({ line, commandLine }) => [line, commandLine])).toEqual([[0, "echo one"], [3, "echo two"]]);
  const buffer = xterm.buffer.active;
  marks.jump("previous");
  expect(buffer.viewportY).toBe(3);
  marks.jump("previous");
  expect(buffer.viewportY).toBe(0);
});

it("leaves other terminals' prompt markers and Enter to Shell integration while it reports the commands", async () => {
  const { xterm, marks } = screen(30, 5, 100, false, true);
  await chunk(xterm, marks, `${osc(133, "A")}${prompt}${osc(133, "B")}`, [{ type: "promptStart", promptId: 1 }]);
  marks.enter();
  await chunk(xterm, marks, `ls\r\n${osc(133, "C")}${start("ls")}a\r\n${osc(133, "D;0")}${end(0)}`, [
    { type: "commandStart", commandLine: "ls", trusted: true },
    { type: "commandEnd", exitCode: 0 },
  ]);
  await chunk(xterm, marks, `${osc(133, "A")}${prompt}`, [{ type: "promptStart", promptId: 2 }]);

  expect(marks.commands()).toMatchObject([{ line: 0, commandLine: "ls", exitCode: 0 }]);
  expect(marks.lastOutput()).toBe("a");
});

it("keeps the commands guessed from Enter when the tab moves to another Window", async () => {
  const source = screen(20, 4);
  for (let i = 0; i < 2; i++) await typed(source.xterm, source.marks, `seq 5`, "1\r\n2\r\n3\r\n4\r\n5\r\n");
  await write(source.xterm, "$ ");

  const target = await moveToAnotherWindow(source);
  expect(target.marks.commands()).toEqual([]);
  target.marks.jump("previous");
  expect(target.xterm.buffer.active.viewportY).toBe(6);
  target.marks.jump("previous");
  expect(target.xterm.buffer.active.viewportY).toBe(0);
});
