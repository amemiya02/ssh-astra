import { Terminal } from "@xterm/xterm";
import { afterEach, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
vi.mock("@/lib/ipc/system", () => ({ pickSavePath: vi.fn(), saveTextFile: vi.fn() }));
import { pickSavePath, saveTextFile } from "@/lib/ipc/system";
import { saveScreenAsText, screenFileName } from "./screen-save";
import { screenText } from "./screen-text";

const terminals: Terminal[] = [];

afterEach(() => {
  terminals.splice(0).forEach((terminal) => terminal.dispose());
  vi.clearAllMocks();
});

function terminal() {
  const xterm = new Terminal({ cols: 20, rows: 4, allowProposedApi: true });
  terminals.push(xterm);
  return xterm;
}

const write = (xterm: Terminal, text: string) => new Promise<void>((resolve) => xterm.write(text, resolve));

it("names the file after the Terminal and the time, without characters a file name cannot hold", () => {
  const at = new Date(2026, 10, 29, 9, 5, 7);
  expect(screenFileName("web-01", at)).toBe("web-01-2026-11-29-090507.txt");
  expect(screenFileName('a/b\\c:d*e?"f<g>h|', at)).toBe("a-b-c-d-e-f-g-h-2026-11-29-090507.txt");
  expect(screenFileName("  ", at)).toBe("terminal-2026-11-29-090507.txt");
});

it("saves everything written before the save, in order, while output goes on", async () => {
  const xterm = terminal();
  await write(xterm, "one\r\n");
  // Still being parsed when the save starts.
  xterm.write("two\r\n");
  let pick!: (path: string) => void;
  vi.mocked(pickSavePath).mockReturnValue(new Promise((resolve) => { pick = resolve; }));
  vi.mocked(saveTextFile).mockResolvedValue();

  const saved = saveScreenAsText(xterm, { title: "Save", name: "web", read: () => screenText(xterm) });
  xterm.write("three\r\n");
  pick("/tmp/web.txt");

  await expect(saved).resolves.toBe("/tmp/web.txt");
  expect(saveTextFile).toHaveBeenCalledWith("/tmp/web.txt", "one\ntwo\nthree\n");
  expect(pickSavePath).toHaveBeenCalledWith(expect.objectContaining({
    title: "Save",
    defaultPath: expect.stringMatching(/^web-\d{4}-\d{2}-\d{2}-\d{6}\.txt$/),
  }));
  // The Terminal itself keeps all of it.
  await write(xterm, "four\r\n");
  expect(screenText(xterm)).toBe("one\ntwo\nthree\nfour\n");
});

it("saves nothing when the picker is cancelled", async () => {
  const xterm = terminal();
  vi.mocked(pickSavePath).mockResolvedValue(null);

  await expect(saveScreenAsText(xterm, { title: "Save", name: "web", read: () => screenText(xterm) })).resolves.toBeNull();
  expect(saveTextFile).not.toHaveBeenCalled();
});
