import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ShellIntegrationEvent } from "@/lib/ipc/terminal";
import { attachCommandDecorations, type CommandMarkColors } from "./command-decorations";
import { attachCommandMarks, type CommandMark, type CommandMarks } from "./command-marks";

const colors: CommandMarkColors = { running: "#2050e0", success: "#109040", failure: "#d02020", interrupted: "#707070" };
const terminals: Terminal[] = [];
/** The colours the scrollbar's overview ruler painted on its last draw. */
let ruler: string[] = [];

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ addListener() {}, removeListener() {} }));
  // jsdom has no canvas; give the overview ruler a context that records what it fills.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    if (!this.classList.contains("xterm-decoration-overview-ruler")) return null;
    const context = {
      fillStyle: "",
      lineWidth: 1,
      clearRect: () => { ruler = []; },
      fillRect: () => { ruler.push(context.fillStyle); },
    };
    return context as unknown as CanvasRenderingContext2D;
  } as never);
});

afterEach(() => {
  terminals.splice(0).forEach((terminal) => terminal.dispose());
  document.body.replaceChildren();
  ruler = [];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function screen() {
  const xterm = new Terminal({ cols: 30, rows: 12, scrollback: 100, allowProposedApi: true });
  terminals.push(xterm);
  const container = document.body.appendChild(document.createElement("div"));
  xterm.open(container);
  const marks = attachCommandMarks(xterm);
  return { xterm, marks, container };
}

const write = (xterm: Terminal, text: string) => new Promise<void>((resolve) => xterm.write(text, resolve));
const prompt = "\x1b]6973;prompt\x07$ \x1b]6973;input\x07";

async function chunk(xterm: Terminal, marks: CommandMarks, text: string, events: ShellIntegrationEvent[]) {
  xterm.write(text);
  for (const event of events) marks.event(event);
  await write(xterm, "");
}

async function begin(xterm: Terminal, marks: CommandMarks, line: string) {
  await chunk(xterm, marks, prompt, [{ type: "promptStart", promptId: 1 }]);
  await chunk(xterm, marks, `${line}\r\n\x1b]6973;start;1;${line}\x07`, [{ type: "commandStart", commandLine: line, trusted: true }]);
}

async function finish(xterm: Terminal, marks: CommandMarks, output: string, code: number) {
  await chunk(xterm, marks, `${output}\r\n\x1b]6973;end;${code}\x07`, [{ type: "commandEnd", exitCode: code }]);
}

const shown = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>(".terminal-command-mark")]
  .filter((element) => element.style.display !== "none")
  .map((element) => ({ state: element.dataset.state, color: element.style.getPropertyValue("--command-mark-color") }));

it("marks successful, failed and running commands at their prompts and on the scrollbar", async () => {
  const { xterm, marks, container } = screen();
  attachCommandDecorations(xterm, marks, { colors, enabled: true });
  await begin(xterm, marks, "true");
  await finish(xterm, marks, "ok", 0);
  await begin(xterm, marks, "false");
  await finish(xterm, marks, "no", 1);
  await begin(xterm, marks, "sleep 9");

  await vi.waitFor(() => expect(shown(container)).toEqual([
    { state: "success", color: colors.success },
    { state: "failure", color: colors.failure },
    { state: "running", color: colors.running },
  ]));
  await vi.waitFor(() => expect(ruler).toEqual(expect.arrayContaining([colors.success, colors.failure, colors.running])));

  await finish(xterm, marks, "", 130);
  await vi.waitFor(() => expect(shown(container).map(({ state }) => state)).toEqual(["success", "failure", "failure"]));
  await vi.waitFor(() => expect(ruler).not.toContain(colors.running));
});

it("marks a command whose shell went away without an exit code apart from the rest", async () => {
  const { xterm, marks, container } = screen();
  attachCommandDecorations(xterm, marks, { colors, enabled: true });
  await begin(xterm, marks, "tail -f log");
  marks.interrupt();
  await write(xterm, "");

  await vi.waitFor(() => expect(shown(container)).toEqual([{ state: "interrupted", color: colors.interrupted }]));
});

it("removes every mark and tick when turned off, and draws them again when turned back on", async () => {
  const { xterm, marks, container } = screen();
  const decorations = attachCommandDecorations(xterm, marks, { colors, enabled: true });
  await begin(xterm, marks, "true");
  await finish(xterm, marks, "", 0);
  await vi.waitFor(() => expect(shown(container)).toHaveLength(1));

  decorations.update({ colors, enabled: false });
  await vi.waitFor(() => expect(container.querySelectorAll(".terminal-command-mark")).toHaveLength(0));
  await vi.waitFor(() => expect(ruler).not.toContain(colors.success));

  const dark = { ...colors, success: "#40e080" };
  decorations.update({ colors: dark, enabled: true });
  await vi.waitFor(() => expect(shown(container)).toEqual([{ state: "success", color: dark.success }]));
});

it("reports the command under the pointer", async () => {
  const { xterm, marks, container } = screen();
  const onHover = vi.fn<(mark: CommandMark | undefined, element?: HTMLElement) => void>();
  attachCommandDecorations(xterm, marks, { colors, enabled: true, onHover });
  await begin(xterm, marks, "make");
  await finish(xterm, marks, "built", 2);
  await vi.waitFor(() => expect(shown(container)).toHaveLength(1));

  const element = container.querySelector<HTMLElement>(".terminal-command-mark")!;
  element.dispatchEvent(new MouseEvent("mouseenter"));
  expect(onHover).toHaveBeenLastCalledWith(expect.objectContaining({ commandLine: "make", exitCode: 2 }), element);
  element.dispatchEvent(new MouseEvent("mouseleave"));
  expect(onHover).toHaveBeenLastCalledWith(undefined);
});

it("scrolls to a command and briefly highlights its prompt and command line", async () => {
  const { xterm, marks, container } = screen();
  const decorations = attachCommandDecorations(xterm, marks, { colors, enabled: false, highlightMs: 400 });
  await begin(xterm, marks, "make");
  await finish(xterm, marks, "built", 0);
  await begin(xterm, marks, "make test");
  const [make] = marks.commands() as [CommandMark];

  expect(decorations.reveal(make)).toBe(true);
  await vi.waitFor(() => expect(container.querySelectorAll(".terminal-command-highlight")).toHaveLength(1));
  await vi.waitFor(() => expect(container.querySelectorAll(".terminal-command-highlight")).toHaveLength(0));

  await write(xterm, "\x1b[?1049h");
  expect(decorations.reveal(make)).toBe(false);
});

it("draws no mark, tick or menu for a command guessed from Enter without Shell integration", async () => {
  const { xterm, marks, container } = screen();
  const onClick = vi.fn();
  attachCommandDecorations(xterm, marks, { colors, enabled: true, onClick });
  await write(xterm, "$ ls");
  marks.enter();
  await write(xterm, "\r\na b\r\n$ ");
  await begin(xterm, marks, "true");
  await finish(xterm, marks, "", 0);

  await vi.waitFor(() => expect(shown(container)).toEqual([{ state: "success", color: colors.success }]));
  expect(ruler.filter((color) => color === colors.running)).toEqual([]);
  container.querySelector<HTMLElement>(".terminal-command-mark")!.click();
  expect(onClick).toHaveBeenCalledWith(expect.objectContaining({ commandLine: "true" }), expect.anything());
  expect(marks.jump("previous")).toBe(true);
});
