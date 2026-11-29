import { SearchAddon } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Terminal } from "@xterm/xterm";
import { afterEach, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
import type { ShellIntegrationEvent } from "@/lib/ipc/terminal";
import { restoreTerminalScreen } from "@/features/workspace/tab-window-move";
import { attachCommandFolds } from "./command-folds";
import { attachCommandMarks, type CommandMark, type CommandMarks } from "./command-marks";

const terminals: Terminal[] = [];

afterEach(() => {
  terminals.splice(0).forEach((terminal) => terminal.dispose());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

/** Selection needs a rendered Terminal; scrolling needs layout, which jsdom lacks, so only an unrendered one scrolls. */
function screen({ cols = 20, rows = 6, scrollback = 100, rendered = false } = {}) {
  const xterm = new Terminal({ cols, rows, scrollback, allowProposedApi: true });
  terminals.push(xterm);
  if (rendered) {
    vi.stubGlobal("matchMedia", () => ({ addListener() {}, removeListener() {} }));
    xterm.open(document.body.appendChild(document.createElement("div")));
  }
  const marks = attachCommandMarks(xterm);
  return { xterm, marks };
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

async function begin(xterm: Terminal, marks: CommandMarks, line: string) {
  await chunk(xterm, marks, prompt, [{ type: "promptStart", promptId: 1 }]);
  await chunk(xterm, marks, `${line}\r\n${start(line)}`, [{ type: "commandStart", commandLine: line, trusted: true }]);
}

async function run(xterm: Terminal, marks: CommandMarks, line: string, output: string, code = 0) {
  await begin(xterm, marks, line);
  await chunk(xterm, marks, `${output}${end(code)}`, [{ type: "commandEnd", exitCode: code }]);
}

/** Prints `count` numbered rows. */
const numbered = (count: number, from = 1) => Array.from({ length: count }, (_, i) => `${from + i}\r\n`).join("");

/** Every row of the normal buffer, trailing blanks trimmed. */
function rowsOf(xterm: Terminal): string[] {
  const buffer = xterm.buffer.normal;
  const rows: string[] = [];
  for (let i = 0; i < buffer.length; i++) rows.push(buffer.getLine(i)!.translateToString(true));
  while (rows.at(-1) === "") rows.pop();
  return rows;
}

const commands = (marks: CommandMarks) => marks.commands() as CommandMark[];

it("hides a finished command's output behind one row under its command line, and shows it again on unfold", async () => {
  const { xterm, marks } = screen();
  await run(xterm, marks, "seq 5", numbered(5));
  await run(xterm, marks, "echo hi", "hi\r\n");
  await chunk(xterm, marks, prompt, [{ type: "promptStart", promptId: 2 }]);
  const [seq, echo] = commands(marks);

  expect(marks.fold(seq!)).toBe(true);
  expect(rowsOf(xterm)).toEqual(["$ seq 5", "", "$ echo hi", "hi", "$ "]);
  expect(marks.folded(seq!)).toMatchObject({ line: 1, rows: 5 });
  expect(marks.folded(echo!)).toBeUndefined();
  // The command's own text is still all there.
  expect(marks.outputText(seq!)).toBe("1\n2\n3\n4\n5");
  expect(echo!.line).toBe(2);

  expect(marks.unfold(seq!)).toBe(true);
  expect(rowsOf(xterm)).toEqual(["$ seq 5", "1", "2", "3", "4", "5", "$ echo hi", "hi", "$ "]);
  expect(marks.folded(seq!)).toBeUndefined();
  expect(echo!.line).toBe(6);
  expect(marks.outputText(echo!)).toBe("hi");
});

it("folds only a finished command with at least two rows of output, and nothing while a full-screen program has the screen", async () => {
  const { xterm, marks } = screen();
  await run(xterm, marks, "true", "");
  await run(xterm, marks, "echo hi", "hi\r\n");
  await run(xterm, marks, "seq 3", numbered(3));
  await begin(xterm, marks, "tail -f log");
  await write(xterm, "a\r\nb\r\nc\r\n");
  const [empty, one, three, running] = commands(marks);

  expect(marks.canFold(empty!)).toBe(false);
  expect(marks.fold(empty!)).toBe(false);
  expect(marks.canFold(one!)).toBe(false);
  expect(marks.canFold(running!)).toBe(false);
  expect(marks.fold(running!)).toBe(false);
  expect(marks.outputText(running!)).toBe("a\nb\nc");

  await write(xterm, "\x1b[?1049h");
  expect(marks.canFold(three!)).toBe(false);
  expect(marks.fold(three!)).toBe(false);
  expect(marks.foldAll()).toBe(false);
  await write(xterm, "\x1b[?1049l");

  expect(marks.canFold(three!)).toBe(true);
  expect(marks.foldAll()).toBe(true);
  expect(marks.folded(three!)).toMatchObject({ line: 4, rows: 3 });
  expect(commands(marks).filter((mark) => marks.folded(mark))).toEqual([three]);
  expect(marks.canFold(three!)).toBe(false);
});

it("folds and unfolds every command at once", async () => {
  const { xterm, marks } = screen({ rows: 8 });
  await run(xterm, marks, "seq 3", numbered(3));
  await run(xterm, marks, "seq 4", numbered(4, 10));
  await chunk(xterm, marks, prompt, [{ type: "promptStart", promptId: 2 }]);
  const all = rowsOf(xterm);

  expect(marks.foldAll()).toBe(true);
  expect(rowsOf(xterm)).toEqual(["$ seq 3", "", "$ seq 4", "", "$ "]);
  expect(marks.foldAll()).toBe(false);

  expect(marks.unfoldAll()).toBe(true);
  expect(rowsOf(xterm)).toEqual(all);
  expect(marks.unfoldAll()).toBe(false);
});

it("keeps the cursor where the shell left it, so output after a fold goes on below the prompt", async () => {
  const { xterm, marks } = screen({ rows: 6 });
  await run(xterm, marks, "seq 4", numbered(4));
  await chunk(xterm, marks, prompt, [{ type: "promptStart", promptId: 2 }]);
  // The output sits on the screen, not in the history above it.
  expect(xterm.buffer.normal.baseY).toBe(0);

  marks.fold(commands(marks)[0]!);
  expect(xterm.buffer.normal.cursorY).toBe(2);
  await write(xterm, "ls\r\nfile\r\n");
  expect(rowsOf(xterm)).toEqual(["$ seq 4", "", "$ ls", "file"]);

  marks.unfold(commands(marks)[0]!);
  expect(rowsOf(xterm)).toEqual(["$ seq 4", "1", "2", "3", "4", "$ ls", "file"]);
  await write(xterm, "next");
  expect(rowsOf(xterm).at(-1)).toBe("next");
});

it("keeps the rows in view where they were when folding above them, and follows the bottom when the view is there", async () => {
  const { xterm, marks } = screen({ rows: 5 });
  await run(xterm, marks, "seq 30", numbered(30));
  await run(xterm, marks, "seq 20", numbered(20, 100));
  await chunk(xterm, marks, prompt, [{ type: "promptStart", promptId: 2 }]);
  const [first, second] = commands(marks);
  const topRow = () => xterm.buffer.normal.getLine(xterm.buffer.normal.viewportY)!.translateToString(true);

  xterm.scrollToLine(40);
  expect(topRow()).toBe("108");
  marks.fold(first!);
  expect(topRow()).toBe("108");

  xterm.scrollToBottom();
  marks.fold(second!);
  const buffer = xterm.buffer.normal;
  expect(buffer.viewportY).toBe(buffer.baseY);
  expect(buffer.getLine(buffer.baseY + buffer.cursorY)!.translateToString(true)).toBe("$ ");

  // Unfolding keeps the top row in view; unfolding all keeps the bottom.
  xterm.scrollToTop();
  marks.unfold(first!);
  expect(topRow()).toBe("$ seq 30");
  xterm.scrollToBottom();
  marks.unfoldAll();
  expect(buffer.viewportY).toBe(buffer.baseY);
  expect(rowsOf(xterm)).toHaveLength(53);
});

it("clears the selection on a fold or unfold, and a selection across a folded command copies its blank row", async () => {
  const { xterm, marks } = screen({ rendered: true });
  await run(xterm, marks, "seq 3", numbered(3));
  await run(xterm, marks, "echo hi", "hi\r\n");
  const [seq] = commands(marks);

  xterm.selectLines(0, 2);
  expect(xterm.getSelection()).toBe("$ seq 3\n1\n2");
  marks.fold(seq!);
  expect(xterm.hasSelection()).toBe(false);

  xterm.selectLines(0, 3);
  expect(xterm.getSelection()).toBe("$ seq 3\n\n$ echo hi\nhi");
  marks.unfold(seq!);
  expect(xterm.hasSelection()).toBe(false);
});

it("finds no text inside a folded command until it is unfolded", async () => {
  const { xterm, marks } = screen({ rendered: true });
  const search = new SearchAddon();
  xterm.loadAddon(search);
  await run(xterm, marks, "cat log", "alpha\r\nneedle\r\nomega\r\n");
  await run(xterm, marks, "echo hi", "hi\r\n");
  const [cat] = commands(marks);

  marks.fold(cat!);
  expect(search.findNext("needle")).toBe(false);
  expect(search.findNext("echo")).toBe(true);

  marks.unfold(cat!);
  expect(search.findNext("needle")).toBe(true);
  expect(xterm.getSelection()).toBe("needle");
});

it("selecting the last command's output unfolds it first", async () => {
  const { xterm, marks } = screen({ rendered: true });
  await run(xterm, marks, "seq 3", numbered(3));
  await chunk(xterm, marks, prompt, [{ type: "promptStart", promptId: 2 }]);
  const [seq] = commands(marks);
  marks.fold(seq!);

  expect(marks.selectOutput()).toBe(true);
  expect(marks.folded(seq!)).toBeUndefined();
  expect(xterm.getSelection()).toBe("1\n2\n3");
});

it("stays folded through a change of width, and unfolds into rows wrapped at the new width", async () => {
  const { xterm, marks } = screen({ cols: 20 });
  await run(xterm, marks, "cat", "abcdefghijkl\r\nxyz\r\n");
  await run(xterm, marks, "echo hi", "hi\r\n");
  const [cat, echo] = commands(marks);
  marks.fold(cat!);

  xterm.resize(8, 6);
  expect(marks.folded(cat!)).toMatchObject({ line: 1, rows: 3 });
  expect(rowsOf(xterm)).toEqual(["$ cat", "", "$ echo h", "i", "hi"]);
  expect(marks.outputText(cat!)).toBe("abcdefghijkl\nxyz");
  expect(marks.outputText(echo!)).toBe("hi");

  marks.unfold(cat!);
  expect(rowsOf(xterm)).toEqual(["$ cat", "abcdefgh", "ijkl", "xyz", "$ echo h", "i", "hi"]);
});

it("forgets a fold once its rows are trimmed from the screen history", async () => {
  const { xterm, marks } = screen({ rows: 4, scrollback: 10 });
  await run(xterm, marks, "seq 5", numbered(5));
  const [seq] = commands(marks);
  marks.fold(seq!);
  const changes = vi.fn();
  marks.subscribe(changes);

  await run(xterm, marks, "seq 30", numbered(30));
  expect(marks.folded(seq!)).toBeUndefined();
  expect(commands(marks).map((mark) => mark.commandLine)).toEqual([]);
  expect(changes).toHaveBeenCalled();
});

it("carries folds to another Window: the moved screen holds the whole output, folded again on arrival", async () => {
  const source = screen();
  await run(source.xterm, source.marks, "seq 4", numbered(4));
  await run(source.xterm, source.marks, "echo hi", "hi\r\n");
  await chunk(source.xterm, source.marks, prompt, [{ type: "promptStart", promptId: 2 }]);
  source.marks.fold(commands(source.marks)[0]!);

  // The Tab move reads the marks before it serializes the screen.
  const marksSnapshot = source.marks.snapshot();
  const serializer = new SerializeAddon();
  serializer.activate(source.xterm);
  const moved = { grid: { cols: source.xterm.cols, rows: source.xterm.rows }, screen: serializer.serialize(), scrollOffset: 0 };
  expect(moved.screen).toContain("4");
  expect(marksSnapshot[0]).toMatchObject({ folded: true });

  const target = screen({ cols: 30 });
  await restoreTerminalScreen(target.xterm, moved, new AbortController().signal, () => target.marks.restore(marksSnapshot));
  const [seq] = commands(target.marks);
  expect(target.marks.folded(seq!)).toMatchObject({ line: 1, rows: 4 });
  expect(rowsOf(target.xterm)).toEqual(["$ seq 4", "", "$ echo hi", "hi", "$ "]);
  expect(target.marks.outputText(seq!)).toBe("1\n2\n3\n4");
});

const placeholders = () => [...document.querySelectorAll<HTMLElement>(".terminal-command-fold")]
  .filter((element) => element.style.display !== "none");

it("labels a folded command's blank row with how many rows it hides, and unfolds it on a click", async () => {
  const { xterm, marks } = screen({ rendered: true });
  const view = attachCommandFolds(xterm, marks, { label: (rows) => `${rows} lines folded`, title: "Unfold" });
  await run(xterm, marks, "seq 5", numbered(5));
  await run(xterm, marks, "seq 3", numbered(3));
  const [five, three] = commands(marks);

  marks.fold(five!);
  marks.fold(three!);
  await vi.waitFor(() => expect(placeholders().map((element) => element.textContent)).toEqual(["5 lines folded", "3 lines folded"]));
  expect(placeholders()[0]!.title).toBe("Unfold");

  placeholders()[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  expect(marks.folded(five!)).toBeUndefined();
  await vi.waitFor(() => expect(placeholders().map((element) => element.textContent)).toEqual(["3 lines folded"]));

  view.dispose();
  await vi.waitFor(() => expect(placeholders()).toEqual([]));
  expect(marks.folded(three!)).toBeDefined();
});
