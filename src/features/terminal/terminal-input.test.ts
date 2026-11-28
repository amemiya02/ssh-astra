import { describe, expect, it } from "vitest";
import { answerPaste, joinPasteLines, pasteLines, planPaste, reviewPaste } from "./terminal-input";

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

  it("asks before a dangerous command goes to more than one Terminal, even on one line or in a full-screen program", () => {
    expect(planPaste("sudo reboot\n", { ...normal, recipients: 2 })).toEqual({ ask: { text: "sudo reboot", lines: 1 } });
    expect(planPaste("rm -rf build", { confirm: false, alternateScreen: true, recipients: 3 })).toEqual({
      ask: { text: "rm -rf build", lines: 1 },
    });
    expect(planPaste("sudo reboot", { ...normal, recipients: 1 })).toEqual({ paste: "sudo reboot" });
    expect(planPaste("echo reboot", { ...normal, recipients: 2 })).toEqual({ paste: "echo reboot" });
  });

  it("still asks about invisible characters in a full-screen program", () => {
    expect(planPaste("a\u202E\nb", { confirm: true, alternateScreen: true })).toEqual({
      ask: { text: "a\u202E\nb", lines: 2, invisibleCharacters: [{ character: "\u202E", offset: 1, line: 1, column: 2 }] },
    });
  });
});

describe("reviewPaste", () => {
  it("checks edited text again for its lines and invisible characters", () => {
    expect(reviewPaste("cd /tmp\nls")).toEqual({ text: "cd /tmp\nls", lines: 2 });
    expect(reviewPaste("cd /tmp\nl\u200Bs")).toEqual({
      text: "cd /tmp\nl\u200Bs", lines: 2, invisibleCharacters: [{ character: "\u200B", offset: 9, line: 2, column: 2 }],
    });
  });
});

describe("joinPasteLines", () => {
  it("joins lines with one space, dropping indentation, blank lines and line continuations", () => {
    expect(joinPasteLines("docker run \\\n  -p 80:80 \\\n  nginx\n")).toBe("docker run -p 80:80 nginx");
    expect(joinPasteLines("cd /tmp &&\r\n\r\n  ls -la\r")).toBe("cd /tmp && ls -la");
    expect(joinPasteLines(" \n\t\n")).toBe("");
  });
});

describe("answerPaste", () => {
  it("pastes the text as it is", () => {
    expect(answerPaste("cd /tmp\nls\n", "asIs")).toEqual({ paste: "cd /tmp\nls\n" });
  });

  it("drops the trailing line break of text edited down to one line, as for any paste", () => {
    expect(answerPaste("ls\n", "asIs")).toEqual({ paste: "ls" });
  });

  it("pastes the lines joined into one, without Enter", () => {
    expect(answerPaste("cd /tmp &&\n  ls\n", "joined")).toEqual({ paste: "cd /tmp && ls" });
  });

  it("sends the text line by line", () => {
    expect(answerPaste("cd /tmp\nls\n", "lineByLine")).toEqual({ sendLines: "cd /tmp\nls\n" });
  });

  it("has nothing to send for empty text", () => {
    expect(answerPaste("", "asIs")).toBeNull();
    expect(answerPaste("\n", "asIs")).toBeNull();
    expect(answerPaste(" \n ", "joined")).toBeNull();
    expect(answerPaste("", "lineByLine")).toBeNull();
  });
});
