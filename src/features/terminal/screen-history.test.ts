import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

const ipc = vi.hoisted(() => ({
  saved: new Map<string, unknown>(),
  saves: [] as { paneId: string; terminalId: number | undefined; durable: boolean; snapshot: Record<string, unknown> }[],
  deleted: [] as string[][],
  saveResult: true,
}));
vi.mock("@/lib/ipc/screens", () => ({
  saveScreenSnapshot: vi.fn(async (paneId: string, terminalId: number | undefined, durable: boolean, snapshot: Record<string, unknown>) => {
    ipc.saves.push({ paneId, terminalId, durable, snapshot });
    if (ipc.saveResult) ipc.saved.set(paneId, snapshot);
    return ipc.saveResult;
  }),
  loadScreenSnapshot: vi.fn(async (paneId: string) => ipc.saved.get(paneId) ?? null),
  deleteScreenSnapshots: vi.fn(async (paneIds: string[]) => {
    ipc.deleted.push([...paneIds]);
    paneIds.forEach((id) => ipc.saved.delete(id));
  }),
}));

import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import { workspaceSetting } from "@/features/workspace/workspace-prefs";
import { getSetting, setSetting } from "@/lib/storage";
import { attachCommandMarks } from "./command-marks";
import { restoreSavedScreen, saveScreenWhenIdle, savedScreens, type SavedScreen } from "./screen-history";
import { watchTerminalBell, watchTerminalNotifications } from "./terminal-notifications";
import { newTrigger } from "./triggers";
import { attachTriggers } from "./xterm-triggers";

const terminals: Terminal[] = [];
const disposers: (() => void)[] = [];

beforeEach(() => {
  ipc.saved.clear();
  ipc.saves.length = 0;
  ipc.deleted.length = 0;
  ipc.saveResult = true;
});

afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  terminals.splice(0).forEach((terminal) => terminal.dispose());
  setSetting(privacyModeSetting, false);
  setSetting(workspaceSetting, { ...getSetting(workspaceSetting), restoreScreens: true, restoreTabs: "layout" });
  vi.unstubAllGlobals();
});

/** A Terminal on the page; `visible` gives it a size, as a shown pane has. */
function terminal(cols: number, rows: number, visible = false) {
  const xterm = new Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true });
  terminals.push(xterm);
  vi.stubGlobal("matchMedia", () => ({ addListener() {}, removeListener() {} }));
  const element = document.body.appendChild(document.createElement("div"));
  if (visible) Object.defineProperty(element, "offsetWidth", { configurable: true, value: 800 });
  xterm.open(element);
  if (visible) Object.defineProperty(xterm.element!, "offsetWidth", { configurable: true, value: 800 });
  return xterm;
}

const write = (xterm: Terminal, text: string) => new Promise<void>((resolve) => xterm.write(text, resolve));

/** Each logical line: wrapped rows joined, trailing blanks dropped. */
function lines(xterm: Terminal): string[] {
  const buffer = xterm.buffer.active;
  const out: string[] = [];
  for (let row = 0; row < buffer.length; row++) {
    const line = buffer.getLine(row)!;
    const text = line.translateToString(true);
    if (line.isWrapped) out[out.length - 1] += text;
    else out.push(text);
  }
  while (out.at(-1) === "") out.pop();
  return out;
}

/** Saves `xterm`'s screen as an idle pane would, and returns what the core was handed. */
async function saveIdle(xterm: Terminal, paneId = "pane", options: Partial<Parameters<typeof saveScreenWhenIdle>[1]> = {}) {
  const saves = ipc.saves.length;
  const saver = saveScreenWhenIdle(xterm, {
    paneId, canSave: () => true, terminal: () => ({ id: 7, durable: false }), offset: () => 4321, idleMs: 10, ...options,
  });
  await write(xterm, "");
  await vi.waitFor(() => expect(ipc.saves.length).toBeGreaterThan(saves));
  // Until the core has answered.
  await new Promise((resolve) => setTimeout(resolve, 0));
  saver.dispose();
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function restored(paneId = "pane"): Promise<SavedScreen> {
  savedScreens.expect([paneId]);
  const saved = await savedScreens.take(paneId);
  savedScreens.done(paneId);
  if (!saved) throw new Error("no saved screen");
  return saved;
}

it("shows a screen saved at one size at the pane's own size, every line in place", async () => {
  const source = terminal(20, 5);
  const text = ["$ printf long", "0123456789abcdefghijklmnopqrstuvwxyz", "\x1b[31mred\x1b[0m done", "$ "];
  await write(source, text.join("\r\n"));
  const before = lines(source);
  await saveIdle(source);
  expect(ipc.saves).toHaveLength(1);
  expect(ipc.saves[0]).toMatchObject({ paneId: "pane", terminalId: 7, durable: false, snapshot: { size: { cols: 20, rows: 5 }, offset: 4321 } });

  const target = terminal(50, 8, true);
  await restoreSavedScreen(target, await restored(), new AbortController().signal, {});
  expect(target.cols).toBe(50);
  expect(lines(target)).toEqual(before);
  expect(lines(target)[1]).toBe("0123456789abcdefghijklmnopqrstuvwxyz");
  // The red word keeps its colour.
  const red = target.buffer.active.getLine(2)!.getCell(0)!;
  expect(red.isFgPalette() && red.getFgColor()).toBe(1);
});

it("saves only once output pauses, and not when turned off or in privacy mode", async () => {
  const xterm = terminal(20, 5);
  const saver = saveScreenWhenIdle(xterm, {
    paneId: "pane", canSave: () => true, terminal: () => ({ id: 1, durable: false }), offset: () => 0, idleMs: 150,
  });
  disposers.push(() => saver.dispose());
  await write(xterm, "one");
  await pause(60);
  await write(xterm, " two");
  await pause(60);
  expect(ipc.saves).toHaveLength(0);
  await vi.waitFor(() => expect(ipc.saves).toHaveLength(1));

  // Nothing new: not saved again.
  await write(xterm, "");
  await pause(250);
  expect(ipc.saves).toHaveLength(1);

  setSetting(privacyModeSetting, true);
  await write(xterm, " three");
  await pause(250);
  setSetting(privacyModeSetting, false);
  setSetting(workspaceSetting, { ...getSetting(workspaceSetting), restoreScreens: false });
  await write(xterm, " four");
  await pause(250);
  setSetting(workspaceSetting, { ...getSetting(workspaceSetting), restoreScreens: true, restoreTabs: "none" });
  await write(xterm, " five");
  await pause(250);
  expect(ipc.saves).toHaveLength(1);
});

it("keeps the screen saved before when a Durable Terminal's point could not be found", async () => {
  const xterm = terminal(20, 5);
  await write(xterm, "first");
  await saveIdle(xterm, "pane", { terminal: () => ({ id: 3, durable: true }) });
  expect(ipc.saves[0]).toMatchObject({ terminalId: 3, durable: true });
  ipc.saveResult = false;
  await write(xterm, " second");
  await saveIdle(xterm, "pane", { terminal: () => ({ id: 3, durable: true }) });
  expect(ipc.saves).toHaveLength(2);
  expect((ipc.saved.get("pane") as { screen: string }).screen).toContain("first");
  expect((ipc.saved.get("pane") as { screen: string }).screen).not.toContain("second");
});

it("restores without firing Triggers, notifications or bells, which work again for the output after it", async () => {
  const source = terminal(30, 5);
  await write(source, "ERROR: disk full\r\n$ ");
  await saveIdle(source);
  const saved = await restored();
  // A screen whose text carries notification and bell sequences too.
  saved.screen += "\x1b]9;restored\x07\x07";

  const target = terminal(30, 5, true);
  const effects: string[] = [];
  const triggers = attachTriggers(target, {
    triggers: () => [{ ...newTrigger("t"), name: "errors", pattern: "ERROR", cooldownSeconds: 0 }],
    target: () => ({}),
    onFire: (_, line) => effects.push(`trigger ${line}`),
  });
  disposers.push(
    () => triggers.dispose(),
    watchTerminalNotifications(target, (body) => effects.push(`notify ${body}`)),
    watchTerminalBell(target, () => effects.push("bell")),
  );
  await restoreSavedScreen(target, saved, new AbortController().signal, { triggers, newShell: "Restored" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(effects).toEqual([]);

  await write(target, "ERROR: again\r\n\x07");
  await vi.waitFor(() => expect(effects).toEqual(expect.arrayContaining(["bell", "trigger ERROR: again"])));
});

it("ends a restored screen with a line before a new shell, back on the normal screen with modes reset", async () => {
  const source = terminal(30, 5);
  await write(source, "$ vim notes\r\n\x1b[?2004h\x1b[?1049hediting notes");
  await saveIdle(source);
  const target = terminal(30, 5, true);
  await restoreSavedScreen(target, await restored(), new AbortController().signal, { newShell: "Restored from the previous session" });

  expect(target.buffer.active.type).toBe("normal");
  expect(target.modes.bracketedPasteMode).toBe(false);
  expect(lines(target)).toEqual(["$ vim notes", "Restored from the previous session"]);
  expect(target.buffer.active.cursorX).toBe(0);
});

it("brings back Command marks, with their times, where the screen shows them", async () => {
  const source = terminal(30, 6);
  const marks = attachCommandMarks(source, { integrated: () => true });
  disposers.push(() => marks.dispose());
  await write(source, "\x1b]6973;prompt\x07$ \x1b]6973;input\x07ls\r\n");
  marks.event({ type: "promptStart", promptId: 1 });
  marks.event({ type: "commandStart", commandLine: "ls", trusted: true });
  await write(source, "a b\r\n");
  marks.event({ type: "commandEnd", exitCode: 2 });
  await write(source, "$ ");
  const before = marks.commands().map(({ line, commandLine, exitCode }) => ({ line, commandLine, exitCode }));
  expect(before).toEqual([{ line: 0, commandLine: "ls", exitCode: 2 }]);
  await saveIdle(source, "pane", { marks: () => marks.snapshot() });

  const target = terminal(40, 8, true);
  const targetMarks = attachCommandMarks(target, { integrated: () => true });
  disposers.push(() => targetMarks.dispose());
  const saved = await restored();
  await restoreSavedScreen(target, saved, new AbortController().signal, { onScreen: () => targetMarks.restore(saved.view.marks) });
  expect(targetMarks.commands().map(({ line, commandLine, exitCode }) => ({ line, commandLine, exitCode }))).toEqual(before);
  expect(targetMarks.outputText(targetMarks.commands()[0]!)).toBe("a b");
  // A screen read back from disk vouches for no command line: Run again asks first.
  expect(saved.view.marks?.[0]?.command).not.toHaveProperty("trusted");
  expect(targetMarks.commands()[0]?.trusted).toBe(false);
});

it("hands a restored pane its screen until its Terminal opens, and only a restored pane", async () => {
  const xterm = terminal(20, 5);
  await write(xterm, "saved");
  await saveIdle(xterm, "restored-pane");
  expect(await savedScreens.take("restored-pane")).toBeNull();

  savedScreens.expect(["restored-pane"]);
  expect((await savedScreens.take("restored-pane"))?.screen).toContain("saved");
  // A retry after a failed connect shows it again.
  expect((await savedScreens.take("restored-pane"))?.screen).toContain("saved");
  savedScreens.done("restored-pane");
  expect(await savedScreens.take("restored-pane")).toBeNull();
});

it("deletes a closed pane's screen after a save still on its way", async () => {
  const xterm = terminal(20, 5);
  await write(xterm, "closing");
  await saveIdle(xterm, "closing-pane");
  await savedScreens.forget(["closing-pane"]);
  expect(ipc.deleted).toEqual([["closing-pane"]]);
  expect(ipc.saved.has("closing-pane")).toBe(false);
});
