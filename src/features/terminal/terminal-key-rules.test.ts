import { describe, expect, it } from "vitest";
import { terminalKeyRule, type KeyRuleEvent, type KeyRulePlatform } from "./terminal-key-rules";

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
