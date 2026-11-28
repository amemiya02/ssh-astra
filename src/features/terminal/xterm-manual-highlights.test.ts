import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { manualHighlightColors } from "@/theme/terminal-themes";
import { appThemes } from "@/theme/themes";
import { attachManualHighlights, highlightableSelection, textOccurrences } from "./xterm-manual-highlights";

const terminals: Terminal[] = [];
const colors = manualHighlightColors(appThemes.light.terminal);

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
  xterm.open(document.body.appendChild(document.createElement("div")));
  const decorate = vi.spyOn(xterm, "registerDecoration");
  /** The live highlights: screen row (in the buffer), column, width and colours. */
  const painted = () => decorate.mock.calls.flatMap(([options], index) => {
    const decoration = decorate.mock.results[index]?.value;
    return decoration && !decoration.isDisposed && !options.marker.isDisposed
      ? [{ row: options.marker.line, x: options.x, width: options.width, background: options.backgroundColor, foreground: options.foregroundColor }]
      : [];
  });
  return { xterm, painted };
}

const write = (xterm: Terminal, text: string) => new Promise<void>((resolve) => xterm.write(text, resolve));

describe("highlightableSelection", () => {
  it("takes one line of up to 200 characters that is not blank", () => {
    expect(highlightableSelection("connection refused")).toBe("connection refused");
    expect(highlightableSelection("x")).toBe("x");
    expect(highlightableSelection("   ")).toBeUndefined();
    expect(highlightableSelection("one\ntwo")).toBeUndefined();
    expect(highlightableSelection("y".repeat(201))).toBeUndefined();
  });
});

describe("textOccurrences", () => {
  it("finds every copy, case and all, without overlapping", () => {
    expect(textOccurrences("aaaa Aa aa", "aa")).toEqual([0, 2, 8]);
    expect(textOccurrences("abc", "abcd")).toEqual([]);
  });
});

it("highlights every copy of the text on the screen in one theme colour and clears them", async () => {
  const { xterm, painted } = screen();
  const highlights = attachManualHighlights(xterm, colors);
  await write(xterm, "port 8080 open\r\n中 port 8080 open\r\nPort 8080 OPEN");
  highlights.add("port 8080");
  const yellow = { background: colors.yellow.background, foreground: colors.yellow.foreground };
  await vi.waitFor(() => expect(painted()).toEqual([
    { row: 0, x: 0, width: 9, ...yellow },
    { row: 1, x: 3, width: 9, ...yellow },
  ]));
  expect(highlights.list()).toEqual([{ text: "port 8080", hue: "yellow" }]);

  highlights.clear();
  expect(painted()).toEqual([]);
  expect(highlights.list()).toEqual([]);
  highlights.dispose();
});

it("gives each further text the next free colour and keeps a text's colour when highlighted again", async () => {
  const { xterm, painted } = screen();
  const highlights = attachManualHighlights(xterm, colors);
  await write(xterm, "GET /a 200\r\nGET /b 404");
  highlights.add("200");
  highlights.add("404");
  highlights.add("200");
  expect(highlights.list()).toEqual([{ text: "200", hue: "yellow" }, { text: "404", hue: "cyan" }]);
  await vi.waitFor(() => expect(painted()).toEqual([
    { row: 0, x: 7, width: 3, background: colors.yellow.background, foreground: colors.yellow.foreground },
    { row: 1, x: 7, width: 3, background: colors.cyan.background, foreground: colors.cyan.foreground },
  ]));
  highlights.dispose();
  expect(painted()).toEqual([]);
});

it("follows the screen as output scrolls it and repaints in a new theme's colours", async () => {
  const { xterm, painted } = screen(2);
  const highlights = attachManualHighlights(xterm, colors);
  await write(xterm, "id 1\r\nid 2");
  highlights.add("id");
  await vi.waitFor(() => expect(painted().map(({ row }) => row)).toEqual([0, 1]));
  await write(xterm, "\r\nid 3\r\nid 4");
  await vi.waitFor(() => expect(painted().map(({ row }) => row)).toEqual([2, 3]));

  const dark = manualHighlightColors(appThemes.dark.terminal);
  highlights.setColors(dark);
  await vi.waitFor(() => expect(painted().map(({ background }) => background)).toEqual([dark.yellow.background, dark.yellow.background]));
  highlights.dispose();
});
