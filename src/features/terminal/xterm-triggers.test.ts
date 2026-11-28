import { SerializeAddon } from "@xterm/addon-serialize";
import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { restoreTerminalScreen } from "@/features/workspace/tab-window-move";
import { manualHighlightColors } from "@/theme/terminal-themes";
import { appThemes } from "@/theme/themes";
import { compilePatterns, matchPatternLines } from "./terminal-highlighting";
import type { HighlightReply, HighlightRequest } from "./terminal-highlight-worker";
import { minTriggerSendCooldownSeconds, newTrigger, type Trigger, type TriggerTarget } from "./triggers";
import { attachTriggers } from "./xterm-triggers";

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

const terminals: Terminal[] = [];
const palette = appThemes.light.terminal;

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

function trigger(patch: Partial<Trigger>): Trigger {
  return { ...newTrigger(patch.id ?? "t"), name: "Watch", pattern: "error", cooldownSeconds: 0, ...patch };
}

function screen(rules: Trigger[], target: TriggerTarget = { hostId: "h1", tags: ["web"] }, cols = 30) {
  const xterm = new Terminal({ cols, rows: 5, scrollback: 100, allowProposedApi: true, theme: palette });
  terminals.push(xterm);
  xterm.open(document.body.appendChild(document.createElement("div")));
  const decorate = vi.spyOn(xterm, "registerDecoration");
  let clock = 1_000_000;
  const fired: [string, string][] = [];
  const triggers = attachTriggers(xterm, {
    triggers: () => rules,
    target: () => target,
    onFire: (rule, line) => fired.push([rule.id, line]),
    now: () => clock,
  });
  /** Live decorations: buffer row, column, width and colours or anchor. */
  const painted = () => decorate.mock.calls.flatMap(([options], index) => {
    const decoration = decorate.mock.results[index]?.value;
    return decoration && !decoration.isDisposed && !options.marker.isDisposed
      ? [{ row: options.marker.line, x: options.x, width: options.width, background: options.backgroundColor, anchor: options.anchor }]
      : [];
  });
  const write = (text: string) => new Promise<void>((resolve) => xterm.write(text, resolve));
  return { xterm, triggers, fired, painted, decorate, write, advance: (ms: number) => { clock += ms; } };
}

it("fires once a line of output matches, with control sequences removed, and highlights the match", async () => {
  const { fired, painted, write } = screen([
    trigger({ id: "notify", pattern: "disk full" }),
    trigger({ id: "mark", pattern: "ERROR", action: { type: "highlight", hue: "red" } }),
  ]);
  await write("ok\r\n\x1b[31mERROR\x1b[0m: \x1b[1mdisk\x1b[0m full\r\n");
  expect(fired).toEqual([["notify", "ERROR: disk full"], ["mark", "ERROR: disk full"]]);
  expect(painted()).toEqual([
    { row: 1, x: 0, width: 5, background: manualHighlightColors(palette).red.background, anchor: undefined },
  ]);
});

it("matches a logical line that wraps over several rows", async () => {
  const { fired, painted, write } = screen([trigger({ pattern: "needle in", action: { type: "highlight", hue: "cyan" } })], {}, 10);
  await write("12345678 needle in a haystack\r\n");
  expect(fired).toEqual([["t", "12345678 needle in a haystack"]]);
  // "needle in" starts at column 9 of the first row and wraps onto the second.
  expect(painted().map(({ row, x, width }) => [row, x, width])).toEqual([[0, 9, 1], [1, 0, 8]]);
});

it("fires on the line being written, such as a prompt, and only once for that line", async () => {
  const { fired, write } = screen([trigger({ pattern: "password:" })]);
  await write("Password: ");
  expect(fired).toEqual([["t", "Password: "]]);
  await write("***");
  expect(fired).toHaveLength(1);
  await write("\r\nPassword: ");
  expect(fired).toEqual([["t", "Password: "], ["t", "Password: "]]);
});

it("does not fire again within its cooldown in the same Terminal", async () => {
  const { fired, write, advance } = screen([trigger({ cooldownSeconds: 5 })]);
  await write("error one\r\n");
  advance(4_000);
  await write("error two\r\n");
  expect(fired.map(([, line]) => line)).toEqual(["error one"]);
  advance(1_000);
  await write("error three\r\n");
  expect(fired.map(([, line]) => line)).toEqual(["error one", "error three"]);
});

it(`waits at least ${minTriggerSendCooldownSeconds} s between sends, so a Trigger cannot answer its own output in a loop`, async () => {
  const { fired, write, advance } = screen([trigger({ pattern: "retry?", action: { type: "send", text: "y", enter: true } })]);
  await write("retry? y\r\n");
  advance(500);
  await write("retry? y\r\n");
  expect(fired).toHaveLength(1);
  advance(500);
  await write("retry? ");
  expect(fired).toHaveLength(2);
});

it("fires only in the Terminals in its scope", async () => {
  const rules = [
    trigger({ id: "all" }),
    trigger({ id: "web", scope: { type: "tags", tags: ["WEB"] } }),
    trigger({ id: "db", scope: { type: "tags", tags: ["db"] } }),
    trigger({ id: "h1", scope: { type: "hosts", hostIds: ["h1"] } }),
    trigger({ id: "h2", scope: { type: "hosts", hostIds: ["h2"] } }),
    trigger({ id: "off", enabled: false }),
  ];
  const remote = screen(rules, { hostId: "h1", tags: ["web"] });
  const local = screen(rules, {});
  await remote.write("error\r\n");
  await local.write("error\r\n");
  expect(remote.fired.map(([id]) => id)).toEqual(["all", "web", "h1"]);
  expect(local.fired.map(([id]) => id)).toEqual(["all"]);
});

it("stays silent while a moved tab's screen is restored, then fires on new output", async () => {
  const source = new Terminal({ cols: 30, rows: 5, allowProposedApi: true });
  terminals.push(source);
  const serializer = new SerializeAddon();
  serializer.activate(source);
  await new Promise<void>((resolve) => source.write("error before the move\r\n$ error at the prompt", resolve));
  const { xterm, triggers, fired, write } = screen([trigger({})]);

  triggers.suspend();
  await restoreTerminalScreen(xterm, { grid: { cols: 30, rows: 5 }, screen: serializer.serialize(), scrollOffset: 0 }, new AbortController().signal);
  triggers.resume();
  await write("\r\n");
  expect(fired).toEqual([]);

  await write("error after the move\r\n");
  expect(fired).toEqual([["t", "error after the move"]]);
});

it("ignores a full-screen program on the alternate screen", async () => {
  const { fired, write } = screen([trigger({})]);
  await write("\x1b[?1049herror in vim\r\nmore\x1b[?1049l");
  expect(fired).toEqual([]);
  await write("error\r\n");
  expect(fired).toEqual([["t", "error"]]);
});

it("shows a hint at the end of the matched line", async () => {
  const { xterm, fired, decorate, write } = screen([
    trigger({ id: "hint", pattern: "oom", action: { type: "hint", text: "Out of memory: check the limits" } }),
    trigger({ id: "named", name: "Segfault", pattern: "segfault", action: { type: "hint", text: "" } }),
  ]);
  const hints: { row: number; render(element: HTMLElement): void }[] = [];
  decorate.mockImplementation((options) => {
    const decoration = Terminal.prototype.registerDecoration.call(xterm, options);
    if (decoration && options.anchor === "right") {
      vi.spyOn(decoration, "onRender").mockImplementation((render) => {
        hints.push({ row: options.marker.line, render });
        return { dispose() {} };
      });
    }
    return decoration;
  });
  await write("killed: oom\r\nsegfault at 0\r\n");
  expect(fired.map(([id]) => id)).toEqual(["hint", "named"]);
  expect(hints.map(({ row }) => row)).toEqual([0, 1]);
  const shown = hints.map(({ render }) => {
    const element = document.createElement("div");
    render(element);
    return [element.textContent, element.className];
  });
  expect(shown).toEqual([["Out of memory: check the limits", "terminal-trigger-hint"], ["Segfault", "terminal-trigger-hint"]]);
});

it("matches regular expressions on the Worker", async () => {
  const requests: HighlightRequest[] = [];
  class TestWorker {
    onmessage: ((event: { data: HighlightReply }) => void) | null = null;
    onerror = null;
    terminate() {}
    postMessage(request: HighlightRequest) {
      requests.push(request);
      const reply = { hits: matchPatternLines(request.lines, compilePatterns(request.rules)) };
      queueMicrotask(() => this.onmessage?.({ data: reply }));
    }
  }
  vi.stubGlobal("Worker", TestWorker);
  const { fired, write } = screen([
    trigger({ id: "regex", kind: "regex", pattern: "exit code [1-9]\\d*" }),
    trigger({ id: "text", pattern: "done" }),
  ]);
  await write("done: exit code 0\r\ndone: exit code 12\r\n");
  await vi.waitFor(() => expect(fired).toHaveLength(3));
  expect(fired).toEqual([["text", "done: exit code 0"], ["regex", "done: exit code 12"], ["text", "done: exit code 12"]]);
  expect(requests[0]).toMatchObject({ triggers: true });
});
