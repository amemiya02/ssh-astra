import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { attachWordHighlights } from "./xterm-word-highlights";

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

function screen(rows = 4) {
  const xterm = new Terminal({ cols: 30, rows, scrollback: 100, allowProposedApi: true });
  terminals.push(xterm);
  const container = document.body.appendChild(document.createElement("div"));
  xterm.open(container);
  const decorate = vi.spyOn(xterm, "registerDecoration");
  /** Where the live highlights are, as screen row (in the buffer), column and width. */
  const highlights = () => decorate.mock.calls.flatMap(([options], index) => {
    const decoration = decorate.mock.results[index]?.value;
    return decoration && !decoration.isDisposed && !options.marker.isDisposed
      ? [{ row: options.marker.line, x: options.x, width: options.width }]
      : [];
  });
  return { xterm, container, highlights };
}

const write = (xterm: Terminal, text: string) => new Promise<void>((resolve) => xterm.write(text, resolve));

it("faintly marks the other whole-word copies of a selected word on the screen", async () => {
  const { xterm, container, highlights } = screen();
  const words = attachWordHighlights(xterm, { suspended: () => false });
  await write(xterm, "foo bar foo\r\nfoobar 中 foo Foo\r\nfoo_x");
  xterm.select(0, 0, 3);
  await vi.waitFor(() => expect(highlights()).toEqual([
    { row: 0, x: 8, width: 3 },
    { row: 1, x: 10, width: 3 },
  ]));
  await vi.waitFor(() => expect(container.querySelectorAll(".terminal-word-highlight")).toHaveLength(2));

  xterm.clearSelection();
  await vi.waitFor(() => expect(highlights()).toEqual([]));
  words.dispose();
});

it("marks nothing for a selection that is not one word, or while find is showing matches", async () => {
  const { xterm, highlights } = screen();
  let finding = true;
  const words = attachWordHighlights(xterm, { suspended: () => finding });
  await write(xterm, "foo bar foo bar");
  xterm.select(0, 0, 3);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(highlights()).toEqual([]);

  finding = false;
  xterm.select(0, 0, 7);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(highlights()).toEqual([]);

  xterm.select(4, 0, 3);
  await vi.waitFor(() => expect(highlights()).toEqual([{ row: 0, x: 12, width: 3 }]));
  words.dispose();
  expect(highlights()).toEqual([]);
});

it("follows the screen as output scrolls it", async () => {
  const { xterm, highlights } = screen(2);
  const words = attachWordHighlights(xterm, { suspended: () => false });
  await write(xterm, "id 1\r\nid 2");
  xterm.select(0, 1, 2);
  await vi.waitFor(() => expect(highlights()).toEqual([{ row: 0, x: 0, width: 2 }]));
  // The screen now shows "id 3" and "id 4".
  await write(xterm, "\r\nid 3\r\nid 4");
  await vi.waitFor(() => expect(highlights()).toEqual([{ row: 2, x: 0, width: 2 }, { row: 3, x: 0, width: 2 }]));
  words.dispose();
});
