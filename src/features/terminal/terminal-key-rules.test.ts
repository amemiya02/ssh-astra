import { describe, expect, it } from "vitest";
import { matchTerminalShortcut, stepShortcut } from "@/features/workspace/shortcuts";
import { keyRuleSequence, terminalKeyRule, type KeyRuleContext, type KeyRuleEvent, type KeyRulePlatform } from "./terminal-key-rules";

const platforms: KeyRulePlatform[] = ["mac", "windows", "other"];

function key(init: Partial<KeyRuleEvent>): KeyRuleEvent {
  return {
    key: "", code: "", keyCode: 0, isComposing: false,
    shiftKey: false, ctrlKey: false, altKey: false, metaKey: false,
    ...init,
  };
}

describe("terminalKeyRule", () => {
  it.each(platforms)("leaves a key the input method is processing to the input method on %s", (platform) => {
    // Chromium during composition, and Chromium for a key an IME takes outside one.
    expect(terminalKeyRule(key({ key: "n", code: "KeyN", keyCode: 229, isComposing: true }), platform)).toBe("inputMethod");
    expect(terminalKeyRule(key({ key: "Process", code: "Comma", keyCode: 229 }), platform)).toBe("inputMethod");
    // WebKit ends the composition before the Enter that confirms it, and still marks the key 229.
    expect(terminalKeyRule(key({ key: "Enter", code: "Enter", keyCode: 229 }), platform)).toBe("inputMethod");
  });

  it.each(platforms)("leaves ordinary keys to xterm and the app on %s", (platform) => {
    expect(terminalKeyRule(key({ key: "Enter", code: "Enter", keyCode: 13 }), platform)).toBeUndefined();
    expect(terminalKeyRule(key({ key: "a", code: "KeyA", keyCode: 65 }), platform)).toBeUndefined();
    expect(terminalKeyRule(key({ key: "1", code: "Digit1", keyCode: 49 }), platform)).toBeUndefined();
    expect(terminalKeyRule(key({ key: " ", code: "Space", keyCode: 32 }), platform)).toBeUndefined();
  });

  it("keeps Shift from blocking the text an input method commits when Shift switches it to English, on Windows", () => {
    expect(terminalKeyRule(key({ key: "Shift", code: "ShiftLeft", keyCode: 16, shiftKey: true }), "windows")).toBe("inputModeSwitch");
    expect(terminalKeyRule(key({ key: "Shift", code: "ShiftRight", keyCode: 16, shiftKey: true }), "windows")).toBe("inputModeSwitch");
    expect(terminalKeyRule(key({ key: "Shift", code: "ShiftLeft", keyCode: 16, shiftKey: true }), "mac")).toBeUndefined();
    expect(terminalKeyRule(key({ key: "Shift", code: "ShiftLeft", keyCode: 16, shiftKey: true }), "other")).toBeUndefined();
  });

  it.each([
    { key: ",", code: "Comma", keyCode: 188 },
    { key: ".", code: "Period", keyCode: 190 },
    { key: "?", code: "Slash", keyCode: 191, shiftKey: true },
    { key: ";", code: "Semicolon", keyCode: 186 },
    { key: "\"", code: "Quote", keyCode: 222, shiftKey: true },
    { key: "[", code: "BracketLeft", keyCode: 219 },
    { key: "]", code: "BracketRight", keyCode: 221 },
    { key: "\\", code: "Backslash", keyCode: 220 },
    { key: "`", code: "Backquote", keyCode: 192 },
    { key: "_", code: "Minus", keyCode: 189, shiftKey: true },
    { key: "!", code: "Digit1", keyCode: 49, shiftKey: true },
    { key: "$", code: "Digit4", keyCode: 52, shiftKey: true },
    { key: "(", code: "Digit9", keyCode: 57, shiftKey: true },
    { key: " ", code: "Space", keyCode: 32, shiftKey: true },
  ])("lets an input method turn $code into Chinese punctuation on Linux", (init) => {
    expect(terminalKeyRule(key(init), "other")).toBe("inputMethodText");
    expect(terminalKeyRule(key(init), "mac")).toBeUndefined();
    expect(terminalKeyRule(key(init), "windows")).toBeUndefined();
  });

  it("leaves punctuation with Ctrl, Alt or Meta to xterm on Linux", () => {
    expect(terminalKeyRule(key({ key: ",", code: "Comma", keyCode: 188, ctrlKey: true }), "other")).toBeUndefined();
    expect(terminalKeyRule(key({ key: ".", code: "Period", keyCode: 190, altKey: true }), "other")).toBeUndefined();
    expect(terminalKeyRule(key({ key: "/", code: "Slash", keyCode: 191, metaKey: true }), "other")).toBeUndefined();
  });
});

const shell: KeyRuleContext = {
  optionAsMeta: false, alternateScreen: false, applicationCursorKeys: false, ctrlCCopies: false, hasSelection: false,
};
const fullScreen: KeyRuleContext = { ...shell, alternateScreen: true };

/** What a key types after its rule: `undefined` leaves the key to xterm. */
function typed(init: Partial<KeyRuleEvent>, platform: KeyRulePlatform, context: KeyRuleContext = shell) {
  const event = key(init);
  const action = terminalKeyRule(event, platform, context);
  return action && keyRuleSequence(action, event, context);
}

const left = { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 };
const right = { key: "ArrowRight", code: "ArrowRight", keyCode: 39 };
const backspace = { key: "Backspace", code: "Backspace", keyCode: 8 };

describe("line editing keys on macOS", () => {
  it("moves by word with Option+Left/Right and deletes a word with Option+Backspace", () => {
    expect(typed({ ...left, altKey: true }, "mac")).toBe("\x1bb");
    expect(typed({ ...right, altKey: true }, "mac")).toBe("\x1bf");
    expect(typed({ ...backspace, altKey: true }, "mac")).toBe("\x1b\x7f");
  });

  it("goes to the start and end of the line with Cmd+Left/Right", () => {
    expect(typed({ ...left, metaKey: true }, "mac")).toBe("\x01");
    expect(typed({ ...right, metaKey: true }, "mac")).toBe("\x05");
  });

  it("sends Home and End to a full-screen program for Cmd+Left/Right", () => {
    expect(typed({ ...left, metaKey: true }, "mac", fullScreen)).toBe("\x1b[H");
    expect(typed({ ...right, metaKey: true }, "mac", fullScreen)).toBe("\x1b[F");
    const appCursor = { ...fullScreen, applicationCursorKeys: true };
    expect(typed({ ...left, metaKey: true }, "mac", appCursor)).toBe("\x1bOH");
    expect(typed({ ...right, metaKey: true }, "mac", appCursor)).toBe("\x1bOF");
  });

  it("leaves arrows with other modifiers, and keys an input method is composing, alone", () => {
    expect(terminalKeyRule(key(left), "mac")).toBeUndefined();
    expect(terminalKeyRule(key({ ...left, altKey: true, shiftKey: true }), "mac")).toBeUndefined();
    expect(terminalKeyRule(key({ ...left, metaKey: true, altKey: true }), "mac")).toBeUndefined();
    expect(terminalKeyRule(key({ ...left, ctrlKey: true }), "mac")).toBeUndefined();
    expect(terminalKeyRule(key({ ...backspace, altKey: true, isComposing: true }), "mac")).toBe("inputMethod");
  });
});

describe("line editing keys on Windows and Linux", () => {
  it.each(["windows", "other"] as const)("moves by word with Ctrl+Left/Right and deletes a word with Ctrl+Backspace on %s", (platform) => {
    expect(typed({ ...left, ctrlKey: true }, platform)).toBe("\x1bb");
    expect(typed({ ...right, ctrlKey: true }, platform)).toBe("\x1bf");
    expect(typed({ ...backspace, ctrlKey: true }, platform)).toBe("\x1b\x7f");
  });

  it.each(["windows", "other"] as const)("leaves Ctrl+arrows to a full-screen program on %s", (platform) => {
    expect(terminalKeyRule(key({ ...left, ctrlKey: true }), platform, fullScreen)).toBeUndefined();
    expect(terminalKeyRule(key({ ...backspace, ctrlKey: true }), platform, fullScreen)).toBeUndefined();
  });

  it("leaves the macOS keys to xterm elsewhere", () => {
    expect(terminalKeyRule(key({ ...left, metaKey: true }), "other")).toBeUndefined();
    expect(terminalKeyRule(key({ ...left, altKey: true }), "windows")).toBeUndefined();
    expect(terminalKeyRule(key({ ...left, ctrlKey: true }), "mac")).toBeUndefined();
  });
});

describe("Ctrl+C copies a selection on Windows and Linux", () => {
  const ctrlC = { key: "c", code: "KeyC", keyCode: 67, ctrlKey: true };
  const copies = { ...shell, ctrlCCopies: true, hasSelection: true };

  it.each(["windows", "other"] as const)("copies while something is selected on %s", (platform) => {
    expect(terminalKeyRule(key(ctrlC), platform, copies)).toBe("copySelection");
    expect(typed(ctrlC, platform, copies)).toBeUndefined();
    // A full-screen program's selection is the app's too.
    expect(terminalKeyRule(key(ctrlC), platform, { ...copies, alternateScreen: true })).toBe("copySelection");
  });

  it.each(["windows", "other"] as const)("interrupts with nothing selected on %s", (platform) => {
    expect(terminalKeyRule(key(ctrlC), platform, { ...copies, hasSelection: false })).toBeUndefined();
  });

  it.each(["windows", "other"] as const)("is off by default on %s", (platform) => {
    expect(terminalKeyRule(key(ctrlC), platform, { ...shell, hasSelection: true })).toBeUndefined();
  });

  it("leaves other chords and composing keys alone", () => {
    expect(terminalKeyRule(key({ ...ctrlC, shiftKey: true }), "other", copies)).toBeUndefined();
    expect(terminalKeyRule(key({ ...ctrlC, altKey: true }), "windows", copies)).toBeUndefined();
    expect(terminalKeyRule(key({ ...ctrlC, keyCode: 229, isComposing: true }), "other", copies)).toBe("inputMethod");
  });

  it("never applies on macOS, where Cmd+C copies", () => {
    expect(terminalKeyRule(key(ctrlC), "mac", copies)).toBeUndefined();
  });
});

describe("Option as Meta", () => {
  const meta = { ...shell, optionAsMeta: true };

  it("types Esc and the key for Option with a letter, digit, punctuation or Space", () => {
    expect(typed({ key: "∫", code: "KeyB", keyCode: 66, altKey: true }, "mac", meta)).toBe("\x1bb");
    expect(typed({ key: "ı", code: "KeyB", keyCode: 66, altKey: true, shiftKey: true }, "mac", meta)).toBe("\x1bB");
    expect(typed({ key: "¡", code: "Digit1", keyCode: 49, altKey: true }, "mac", meta)).toBe("\x1b1");
    expect(typed({ key: "⁄", code: "Digit1", keyCode: 49, altKey: true, shiftKey: true }, "mac", meta)).toBe("\x1b!");
    expect(typed({ key: "≥", code: "Period", keyCode: 190, altKey: true }, "mac", meta)).toBe("\x1b.");
    expect(typed({ key: " ", code: "Space", keyCode: 32, altKey: true }, "mac", meta)).toBe("\x1b ");
  });

  it("types Meta for a dead key and follows the layout's letter", () => {
    // Option+E starts an accent; with Option as Meta it is Meta+e.
    expect(typed({ key: "Dead", code: "KeyE", keyCode: 229, altKey: true }, "mac", meta)).toBe("\x1be");
    // AZERTY: the key at Q types "a".
    expect(typed({ key: "æ", code: "KeyQ", keyCode: 65, altKey: true }, "mac", meta)).toBe("\x1ba");
  });

  it("is off by default and leaves Option's own characters", () => {
    expect(terminalKeyRule(key({ key: "∫", code: "KeyB", keyCode: 66, altKey: true }), "mac")).toBeUndefined();
  });

  it("leaves Cmd and Ctrl chords, arrows and composing keys alone", () => {
    expect(terminalKeyRule(key({ key: "b", code: "KeyB", keyCode: 66, altKey: true, metaKey: true }), "mac", meta)).toBeUndefined();
    expect(terminalKeyRule(key({ key: "b", code: "KeyB", keyCode: 66, altKey: true, ctrlKey: true }), "mac", meta)).toBeUndefined();
    expect(typed({ ...left, altKey: true }, "mac", meta)).toBe("\x1bb");
    expect(terminalKeyRule(key({ key: "b", code: "KeyB", keyCode: 229, altKey: true, isComposing: true }), "mac", meta)).toBe("inputMethod");
  });

  it("only applies on macOS", () => {
    expect(terminalKeyRule(key({ key: "b", code: "KeyB", keyCode: 66, altKey: true }), "windows", meta)).toBeUndefined();
    expect(terminalKeyRule(key({ key: "b", code: "KeyB", keyCode: 66, altKey: true }), "other", meta)).toBeUndefined();
  });
});

describe("key rules and shortcuts", () => {
  const codes = [
    ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map((letter) => `Key${letter}`),
    ..."0123456789".split("").map((digit) => `Digit${digit}`),
    "Backquote", "Minus", "Equal", "BracketLeft", "BracketRight", "Backslash", "Semicolon", "Quote",
    "Comma", "Period", "Slash", "IntlBackslash", "Space", "Enter", "Tab", "Escape", "Backspace", "Delete",
    "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown",
    ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`),
  ];
  const symbols: Record<string, [string, string]> = {
    Backquote: ["`", "~"], Minus: ["-", "_"], Equal: ["=", "+"], BracketLeft: ["[", "{"], BracketRight: ["]", "}"],
    Backslash: ["\\", "|"], Semicolon: [";", ":"], Quote: ["'", "\""], Comma: [",", "<"], Period: [".", ">"],
    Slash: ["/", "?"], IntlBackslash: ["§", "±"], Space: [" ", " "],
    Digit0: ["0", ")"], Digit1: ["1", "!"], Digit2: ["2", "@"], Digit3: ["3", "#"], Digit4: ["4", "$"],
    Digit5: ["5", "%"], Digit6: ["6", "^"], Digit7: ["7", "&"], Digit8: ["8", "*"], Digit9: ["9", "("],
  };
  /** Every key with every combination of modifiers, `key` as a US layout types it. */
  const chords = codes.flatMap((code) => Array.from({ length: 16 }, (_, bits) => {
    const shiftKey = (bits & 1) !== 0;
    const letter = code.startsWith("Key") ? code.slice(3) : undefined;
    return key({
      code,
      key: letter ? (shiftKey ? letter : letter.toLowerCase()) : symbols[code]?.[shiftKey ? 1 : 0] ?? code,
      keyCode: letter ? letter.charCodeAt(0) : 0,
      shiftKey, altKey: (bits & 2) !== 0, ctrlKey: (bits & 4) !== 0, metaKey: (bits & 8) !== 0,
    });
  }));

  it.each(platforms)("never takes a key the shortcut table binds on %s", (platform) => {
    const table = platform === "mac" ? "mac" : "other";
    const context = { ...shell, optionAsMeta: true, ctrlCCopies: true, hasSelection: true };
    const taken = chords.filter((chord) => {
      const action = terminalKeyRule(chord, platform, context);
      return action === "copySelection" || (action !== undefined && keyRuleSequence(action, chord, context) !== undefined);
    });
    expect(taken.length).toBeGreaterThan(0);
    const conflicts = taken.filter((chord) =>
      // `take` covers single chords and two-stroke shortcuts' leaders.
      stepShortcut(null, chord, table, "terminal").take || matchTerminalShortcut(chord, table) !== null);
    expect(conflicts).toEqual([]);
  });
});
