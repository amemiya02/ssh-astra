import { describe, expect, it } from "vitest";
import { pasteLines, planPaste } from "./terminal-input";

describe("pasteLines", () => {
  it("counts a single line as one, even with a trailing line break", () => {
    expect(pasteLines("ls -la")).toBe(1);
    expect(pasteLines("ls -la\n")).toBe(1);
    expect(pasteLines("ls -la\r\n")).toBe(1);
  });

  it("counts every line of multi-line text, whatever the line endings", () => {
    expect(pasteLines("cd /tmp\nrm -rf *")).toBe(2);
    expect(pasteLines("a\r\nb\rc\n")).toBe(3);
  });

  it("counts empty text as nothing to paste", () => {
    expect(pasteLines("")).toBe(0);
  });
});

describe("planPaste", () => {
  const normal = { confirm: true, alternateScreen: false };

  it("marks invisible characters and still asks when multi-line confirmation is off", () => {
    const text = "echo\u202Ex\u200B\r\né😀\u001B\u{E0061}\r\u034F\u2028";

    expect(planPaste(text, { confirm: false, alternateScreen: false })).toEqual({
      ask: {
        text,
        lines: 3,
        invisibleCharacters: [
          { character: "\u202E", offset: 4, line: 1, column: 5 },
          { character: "\u200B", offset: 6, line: 1, column: 7 },
          { character: "\u001B", offset: 12, line: 2, column: 3 },
          { character: "\u{E0061}", offset: 13, line: 2, column: 4 },
          { character: "\u034F", offset: 16, line: 3, column: 1 },
          { character: "\u2028", offset: 17, line: 3, column: 2 },
        ],
      },
    });
  });

  it("asks before pasting several lines while confirmation is on", () => {
    expect(planPaste("cd /tmp\nrm -rf *", normal)).toEqual({ ask: { text: "cd /tmp\nrm -rf *", lines: 2 } });
  });

  it("pastes several lines straight away once confirmation is off", () => {
    expect(planPaste("cd /tmp\nrm -rf *", { confirm: false, alternateScreen: false })).toEqual({ paste: "cd /tmp\nrm -rf *" });
  });

  it("pastes a single line without asking, and nothing for empty text", () => {
    expect(planPaste("ls -la", normal)).toEqual({ paste: "ls -la" });
    expect(planPaste("echo\t'你好 👋 مرحبا'", normal)).toEqual({ paste: "echo\t'你好 👋 مرحبا'" });
    expect(planPaste("", normal)).toBeNull();
  });

  it("drops the one line break after a single line, so the command waits for Enter", () => {
    expect(planPaste("ls\n", normal)).toEqual({ paste: "ls" });
    expect(planPaste("echo\t'你好 👋 مرحبا'\r\n", normal)).toEqual({ paste: "echo\t'你好 👋 مرحبا'" });
    expect(planPaste("rm -rf build\r", { confirm: false, alternateScreen: true })).toEqual({ paste: "rm -rf build" });
    expect(planPaste("\n", normal)).toBeNull();
  });

  it("keeps the line breaks of anything longer than one line", () => {
    expect(planPaste("ls\n\n", normal)).toEqual({ ask: { text: "ls\n\n", lines: 2 } });
    expect(planPaste("cd /tmp\nls\n", { confirm: false, alternateScreen: false })).toEqual({ paste: "cd /tmp\nls\n" });
  });

  it("still marks invisible characters in a single line it trims", () => {
    expect(planPaste("ls\u200B\n", normal)).toEqual({
      ask: { text: "ls\u200B", lines: 1, invisibleCharacters: [{ character: "\u200B", offset: 2, line: 1, column: 3 }] },
    });
  });

  it("pastes several lines into a full-screen program without asking", () => {
    expect(planPaste("line one\nline two\n", { confirm: true, alternateScreen: true })).toEqual({ paste: "line one\nline two\n" });
  });

  it("still asks about invisible characters in a full-screen program", () => {
    expect(planPaste("a\u202E\nb", { confirm: true, alternateScreen: true })).toEqual({
      ask: { text: "a\u202E\nb", lines: 2, invisibleCharacters: [{ character: "\u202E", offset: 1, line: 1, column: 2 }] },
    });
  });
});
