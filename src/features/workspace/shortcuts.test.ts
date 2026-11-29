import { describe, expect, it } from "vitest";
import {
  captureGlobalShortcut,
  captureShortcut,
  parseGlobalShortcut,
  shortcutsUnderGlobal,
  editShortcut,
  matchFileHistoryShortcut,
  matchFilePreviewShortcut,
  matchFileTerminalShortcut,
  matchShortcut,
  matchUnclaimedShortcut,
  matchTerminalShortcut,
  paneNumberModifiers,
  resolveShortcuts,
  captureSecondStroke,
  leaderTimeout,
  parseShortcutOverrides,
  releaseShortcutKey,
  sequenceLabel,
  sequenceTimeout,
  shortcutLabel,
  shortcutLabels,
  shortcutNames,
  stepShortcut,
  takesSecondStroke,
  type KeyChord,
  type KeyFocus,
  type KeySequence,
  type Modifier,
  type ResolvedShortcuts,
  type ShortcutName,
} from "./shortcuts";

const chord = (key: string, mods: Partial<Omit<KeyChord, "key" | "code">> = {}, code?: string): KeyChord => ({
  key,
  code: code ?? (key.length === 1 && /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : key),
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});

it("reports a conflict with Terminal Find and replaces its binding only when requested", () => {
  const find = chord("F", { ctrlKey: true, shiftKey: true });
  const proposed = { code: "KeyF", key: "F", mods: ["ctrl", "shift"] } as const;
  expect(editShortcut("other", {}, "newTab", proposed)).toEqual({ conflicts: ["find"] });

  const replaced = editShortcut("other", {}, "newTab", proposed, true);
  expect(replaced).toEqual({ overrides: { newTab: proposed, find: null } });
  const resolved = resolveShortcuts("other", "overrides" in replaced ? replaced.overrides : {});
  expect(matchShortcut(find, resolved)).toEqual({ type: "newTab" });
  expect(matchTerminalShortcut(find, resolved)).toBeNull();
  expect(shortcutLabel("newTab", resolved)).toBe("Ctrl+Shift+F");
  expect(shortcutLabel("find", resolved)).toBe("");
});

it("rebinds all alternatives for an action and checks conflicts when restoring its defaults", () => {
  const custom = { code: "KeyF", key: "F", mods: ["meta", "alt"] } as const;
  const overrides = {
    nextTab: custom,
    find: { code: "Tab", key: "Tab", mods: ["ctrl"] } as const,
  };
  const resolved = resolveShortcuts("mac", overrides);
  expect(matchShortcut(chord("f", { metaKey: true, altKey: true }), resolved)).toEqual({ type: "cycleTab", step: 1 });
  expect(matchShortcut(chord("}", { metaKey: true, shiftKey: true }, "BracketRight"), resolved)).toBeNull();
  expect(matchTerminalShortcut(chord("Tab", { ctrlKey: true }), resolved)).toBe("find");
  expect(editShortcut("mac", overrides, "nextTab", undefined)).toEqual({ conflicts: ["find"] });
  expect(editShortcut("mac", overrides, "nextTab", undefined, true)).toEqual({ overrides: { find: null } });
});

it("reserves non-macOS Ctrl+letter for the shell while preserving the app-only palette default", () => {
  const ctrlK = chord("k", { ctrlKey: true });
  expect(captureShortcut(ctrlK, "other")).toEqual({ issue: "shellCtrlLetter" });
  expect(captureShortcut(chord("Ж", { ctrlKey: true }, "KeyS"), "other")).toEqual({ issue: "shellCtrlLetter" });
  expect(captureShortcut(ctrlK, "mac")).toEqual({ chord: { code: "KeyK", key: "k", mods: ["ctrl"] } });
  const resolved = resolveShortcuts("other", { newTab: { code: "KeyK", key: "k", mods: ["ctrl"] } });
  expect(matchShortcut(ctrlK, resolved)).toBeNull();
  expect(matchShortcut(ctrlK, resolved, "app")).toEqual({ type: "openPalette" });
});

it("finds conflicts with the symbol aliases for Terminal font zoom", () => {
  const plus = { code: "Equal", key: "+", mods: ["meta", "shift"] } as const;
  expect(editShortcut("mac", {}, "find", plus)).toEqual({ conflicts: ["terminalZoomIn"] });
});

describe("matchShortcut on macOS", () => {
  const mac = (c: KeyChord) => matchShortcut(c, "mac");

  it("uses ⌘ for tabs and splits, like iTerm", () => {
    expect(mac(chord("t", { metaKey: true }))).toEqual({ type: "newTab" });
    expect(mac(chord("w", { metaKey: true }))).toEqual({ type: "closePane" });
    expect(mac(chord("d", { metaKey: true }))).toEqual({ type: "split", orientation: "horizontal" });
    expect(mac(chord("D", { metaKey: true, shiftKey: true }))).toEqual({ type: "split", orientation: "vertical" });
    expect(mac(chord("}", { metaKey: true, shiftKey: true }, "BracketRight"))).toEqual({ type: "cycleTab", step: 1 });
    expect(mac(chord("{", { metaKey: true, shiftKey: true }, "BracketLeft"))).toEqual({ type: "cycleTab", step: -1 });
    expect(mac(chord("]", { metaKey: true }, "BracketRight"))).toEqual({ type: "cyclePane", step: 1 });
    expect(mac(chord("[", { metaKey: true }, "BracketLeft"))).toEqual({ type: "cyclePane", step: -1 });
    expect(mac(chord("3", { metaKey: true }, "Digit3"))).toEqual({ type: "goToTab", index: 2 });
  });

  it("leaves Ctrl chords to the shell", () => {
    expect(mac(chord("d", { ctrlKey: true }))).toBeNull();
    expect(mac(chord("w", { ctrlKey: true }))).toBeNull();
    expect(mac(chord("t"))).toBeNull();
  });
});

describe("matchShortcut on Windows and Linux", () => {
  const pc = (c: KeyChord) => matchShortcut(c, "other");

  it("uses Ctrl+Shift so Ctrl+D, Ctrl+W and Ctrl+T still reach the shell", () => {
    expect(pc(chord("T", { ctrlKey: true, shiftKey: true }))).toEqual({ type: "newTab" });
    expect(pc(chord("W", { ctrlKey: true, shiftKey: true }))).toEqual({ type: "closePane" });
    expect(pc(chord("E", { ctrlKey: true, shiftKey: true }))).toEqual({ type: "split", orientation: "horizontal" });
    expect(pc(chord("O", { ctrlKey: true, shiftKey: true }))).toEqual({ type: "split", orientation: "vertical" });
    expect(pc(chord("d", { ctrlKey: true }))).toBeNull();
    expect(pc(chord("w", { ctrlKey: true }))).toBeNull();
    expect(pc(chord("t", { ctrlKey: true }))).toBeNull();
  });

  it("switches tabs with Ctrl+Tab and Ctrl+PageUp/PageDown, panes with Ctrl+Shift+N/P, tabs by number with Alt", () => {
    expect(pc(chord("Tab", { ctrlKey: true }))).toEqual({ type: "cycleTab", step: 1 });
    expect(pc(chord("Tab", { ctrlKey: true, shiftKey: true }))).toEqual({ type: "cycleTab", step: -1 });
    expect(pc(chord("PageDown", { ctrlKey: true }))).toEqual({ type: "cycleTab", step: 1 });
    expect(pc(chord("PageUp", { ctrlKey: true }))).toEqual({ type: "cycleTab", step: -1 });
    expect(pc(chord("N", { ctrlKey: true, shiftKey: true }))).toEqual({ type: "cyclePane", step: 1 });
    expect(pc(chord("P", { ctrlKey: true, shiftKey: true }))).toEqual({ type: "cyclePane", step: -1 });
    expect(pc(chord("1", { altKey: true }, "Digit1"))).toEqual({ type: "goToTab", index: 0 });
  });
});

describe("matchShortcut on every platform", () => {
  it("cycles tabs with Ctrl+Tab and moves the active tab with Ctrl+Shift+PageUp/PageDown", () => {
    for (const platform of ["mac", "other"] as const) {
      expect(matchShortcut(chord("Tab", { ctrlKey: true }), platform)).toEqual({ type: "cycleTab", step: 1 });
      expect(matchShortcut(chord("PageDown", { ctrlKey: true, shiftKey: true }), platform)).toEqual({
        type: "moveTab",
        step: 1,
      });
      expect(matchShortcut(chord("PageUp", { ctrlKey: true, shiftKey: true }), platform)).toEqual({
        type: "moveTab",
        step: -1,
      });
    }
  });

  it("goes to the last tab with 9, as browsers do", () => {
    expect(matchShortcut(chord("9", { metaKey: true }, "Digit9"), "mac")).toEqual({ type: "goToTab", index: -1 });
  });

  it("matches by physical key, so non-US layouts and Shift-ed symbols still work", () => {
    expect(matchShortcut(chord("†", { metaKey: true, altKey: false }, "KeyT"), "mac")).toEqual({ type: "newTab" });
  });
});

it.each([
  ["mac", { metaKey: true, shiftKey: true }, "⇧⌘T"],
  ["other", { ctrlKey: true, altKey: true, shiftKey: true }, "Ctrl+Alt+Shift+T"],
] as const)("reopens the last closed tab on %s, next to New Local terminal", (platform, mods, label) => {
  expect(matchShortcut(chord("T", mods), platform)).toEqual({ type: "reopenClosedTab" });
  expect(shortcutLabel("reopenClosedTab", platform)).toBe(label);
  // Ctrl+Shift+T stays New Local terminal elsewhere.
  expect(matchShortcut(chord("T", { ctrlKey: true, shiftKey: true }), "other")).toEqual({ type: "newTab" });
});

it.each([
  ["mac", { metaKey: true, shiftKey: true }, "⇧⌘F"],
  ["other", { ctrlKey: true, altKey: true, shiftKey: true }, "Ctrl+Alt+Shift+F"],
] as const)("toggles Focus mode from a focused Terminal on %s", (platform, mods, label) => {
  expect(matchShortcut(chord("F", mods), platform, "terminal")).toEqual({ type: "toggleFocusMode" });
  expect(shortcutLabel("toggleFocusMode", platform)).toBe(label);
  // Ctrl+Shift+F stays Find in Terminal elsewhere.
  expect(matchTerminalShortcut(chord("F", { ctrlKey: true, shiftKey: true }), "other")).toBe("find");
});

describe("pane layout shortcuts", () => {
  it.each([
    ["mac", { metaKey: true }, "⇧⌘Enter", "⌥⌘"],
    ["other", { ctrlKey: true }, "Ctrl+Shift+Enter", "Ctrl+Alt+Shift+"],
  ] as const)("maximizes and swaps panes from a focused Terminal on %s", (platform, mod, maximizeLabel, swapPrefix) => {
    expect(matchShortcut(chord("Enter", { ...mod, shiftKey: true }), platform)).toEqual({ type: "toggleMaximizePane" });
    expect(shortcutLabel("toggleMaximizePane", platform)).toBe(maximizeLabel);

    const swapMods = { ...mod, altKey: true, shiftKey: platform === "other" };
    for (const [code, direction, name, label] of [
      ["ArrowLeft", "left", "swapPaneLeft", "←"],
      ["ArrowRight", "right", "swapPaneRight", "→"],
      ["ArrowUp", "up", "swapPaneUp", "↑"],
      ["ArrowDown", "down", "swapPaneDown", "↓"],
    ] as const) {
      expect(matchShortcut(chord(code, swapMods), platform)).toEqual({ type: "swapPane", direction });
      expect(shortcutLabel(name, platform)).toBe(swapPrefix + label);
    }
  });
});

describe("focus by direction shortcuts", () => {
  const arrows = [
    ["ArrowLeft", "left", "focusPaneLeft", "←"],
    ["ArrowRight", "right", "focusPaneRight", "→"],
    ["ArrowUp", "up", "focusPaneUp", "↑"],
    ["ArrowDown", "down", "focusPaneDown", "↓"],
  ] as const;

  it.each([
    ["mac", { ctrlKey: true, metaKey: true }, "⌃⌘"],
    ["other", { altKey: true, shiftKey: true }, "Alt+Shift+"],
  ] as const)("moves focus with arrows from a focused Terminal on %s", (platform, mods, prefix) => {
    for (const [code, direction, name, label] of arrows) {
      expect(matchShortcut(chord(code, mods), platform)).toEqual({ type: "focusPaneInDirection", direction });
      expect(shortcutLabel(name, platform)).toBe(prefix + label);
    }
  });

  it.each(["mac", "other"] as const)("takes no chord another default binds on %s", (platform) => {
    // Restoring a default reports every other action already on its chord, pane swaps included.
    for (const [, , name] of arrows) expect(editShortcut(platform, {}, name, undefined)).toEqual({ overrides: {} });
  });

  it("can be rebound, freeing the default chord", () => {
    const rebound = editShortcut("mac", {}, "focusPaneLeft", { code: "KeyH", key: "h", mods: ["ctrl", "meta"] });
    if (!("overrides" in rebound)) throw new Error("unexpected conflict");
    const resolved = resolveShortcuts("mac", rebound.overrides);
    expect(matchShortcut(chord("h", { ctrlKey: true, metaKey: true }), resolved)).toEqual({ type: "focusPaneInDirection", direction: "left" });
    expect(matchShortcut(chord("ArrowLeft", { ctrlKey: true, metaKey: true }), resolved)).toBeNull();
  });

  it("reports the swap it would displace when rebound onto a swap chord", () => {
    const swapLeft = { code: "ArrowLeft", key: "ArrowLeft", mods: ["meta", "alt"] } as const;
    expect(editShortcut("mac", {}, "focusPaneLeft", swapLeft)).toEqual({ conflicts: ["swapPaneLeft"] });
  });
});

describe("pane resize shortcuts", () => {
  const arrows = [
    ["ArrowLeft", "left", "resizePaneLeft", "←"],
    ["ArrowRight", "right", "resizePaneRight", "→"],
    ["ArrowUp", "up", "resizePaneUp", "↑"],
    ["ArrowDown", "down", "resizePaneDown", "↓"],
  ] as const;

  it("move the divider with the focus-by-direction chord plus Shift from a focused Terminal on macOS", () => {
    for (const [code, direction, name, label] of arrows) {
      expect(matchShortcut(chord(code, { ctrlKey: true, metaKey: true, shiftKey: true }), "mac")).toEqual({ type: "resizePane", direction });
      expect(shortcutLabel(name, "mac")).toBe("⌃⇧⌘" + label);
    }
  });

  it("are Ctrl+Shift+S then an arrow elsewhere, each further arrow moving the divider again", () => {
    const leader = chord("S", { ctrlKey: true, shiftKey: true });
    for (const [code, direction, name, label] of arrows) {
      expect(shortcutLabel(name, "other")).toBe(`Ctrl+Shift+S ${label}`);
      const waiting = stepShortcut(null, leader, "other", "terminal").sequence;
      const resized = stepShortcut(waiting, chord(code), "other", "terminal");
      expect(resized.command).toEqual({ type: "resizePane", direction });
      // Pressed again or held down, the arrow keeps resizing for a moment without the leader.
      const again = stepShortcut(resized.sequence, { ...chord(code), repeat: true }, "other", "terminal");
      expect(again.command).toEqual({ type: "resizePane", direction });
      expect(sequenceTimeout(again.sequence)).toBe(1000);
      expect(sequenceLabel(again.sequence, "other")).toBe("Ctrl+Shift+S");
      // The other arrows resize too, as their own shortcuts.
      expect(stepShortcut(resized.sequence, chord("ArrowUp"), "other", "terminal").take).toBe(true);
      // Any other key ends it and goes on to the shell.
      expect(stepShortcut(resized.sequence, chord("a"), "other", "terminal")).toEqual({ take: false, sequence: null });
      expect(stepShortcut(resized.sequence, chord("Escape"), "other", "terminal")).toEqual({ take: true, sequence: null });
    }
    // The Win key no longer takes part: the system keeps Win+arrows.
    expect(matchShortcut(chord("ArrowRight", { altKey: true, shiftKey: true, metaKey: true }), "other")).toBeNull();
  });

  it.each(["mac", "other"] as const)("takes no chord another default binds on %s", (platform) => {
    for (const [, , name] of arrows) expect(editShortcut(platform, {}, name, undefined)).toEqual({ overrides: {} });
  });

  it("can be rebound, freeing the default chord", () => {
    const rebound = editShortcut("other", {}, "resizePaneRight", { code: "KeyL", key: "L", mods: ["ctrl", "alt", "shift"] });
    if (!("overrides" in rebound)) throw new Error("unexpected conflict");
    const resolved = resolveShortcuts("other", rebound.overrides);
    expect(matchShortcut(chord("L", { ctrlKey: true, altKey: true, shiftKey: true }), resolved)).toEqual({ type: "resizePane", direction: "right" });
    const waiting = stepShortcut(null, chord("S", { ctrlKey: true, shiftKey: true }), resolved, "terminal").sequence;
    expect(stepShortcut(waiting, chord("ArrowRight"), resolved, "terminal").command).toBeUndefined();
    expect(stepShortcut(waiting, chord("ArrowLeft"), resolved, "terminal").command).toEqual({ type: "resizePane", direction: "left" });
    expect(shortcutLabel("resizePaneRight", resolved)).toBe("Ctrl+Alt+Shift+L");
  });
});

describe("pane number shortcuts", () => {
  it.each([
    ["mac", { ctrlKey: true, metaKey: true }, "⌃⌘", ["ctrl", "meta"]],
    ["other", { altKey: true, shiftKey: true }, "Alt+Shift+", ["alt", "shift"]],
  ] as const)("go to pane 1 to 8 from a focused Terminal on %s, with the focus-by-direction modifiers", (platform, mods, prefix, held) => {
    for (let number = 1; number <= 8; number++) {
      expect(matchShortcut(chord(String(number), mods, `Digit${number}`), platform)).toEqual({ type: "focusPaneNumber", index: number - 1 });
      expect(shortcutLabel(`pane${number}` as ShortcutName, platform)).toBe(`${prefix}${number}`);
    }
    expect(matchShortcut(chord("9", mods, "Digit9"), platform)).toBeNull();
    expect(paneNumberModifiers(resolveShortcuts(platform, {}))).toEqual(held);
  });

  it.each(["mac", "other"] as const)("takes no chord another default binds on %s", (platform) => {
    for (let number = 1; number <= 8; number++) {
      expect(editShortcut(platform, {}, `pane${number}` as ShortcutName, undefined)).toEqual({ overrides: {} });
    }
  });

  it("follows pane 1's binding for the modifiers to hold, and has none when it is unassigned", () => {
    const rebound = resolveShortcuts("mac", { pane1: { code: "Digit1", key: "1", mods: ["alt", "meta"] } });
    expect(paneNumberModifiers(rebound)).toEqual(["alt", "meta"]);
    expect(paneNumberModifiers(resolveShortcuts("mac", { pane1: null }))).toBeUndefined();
  });
});

describe("shortcutLabel", () => {
  it("shows each platform's own notation", () => {
    expect(shortcutLabel("newTab", "mac")).toBe("⌘T");
    expect(shortcutLabel("splitDown", "mac")).toBe("⇧⌘D");
    expect(shortcutLabel("newTab", "other")).toBe("Ctrl+Shift+T");
    expect(shortcutLabel("splitRight", "other")).toBe("Ctrl+Shift+E");
  });
});

describe("Terminal font zoom shortcuts", () => {
  it.each([
    ["mac", { metaKey: true }, "⌘"],
    ["other", { ctrlKey: true }, "Ctrl+"],
  ] as const)("zooms with the platform modifier and the plus or minus key on %s", (platform, mods, prefix) => {
    const increase = { type: "zoomTerminalFont", step: 1 };
    expect(matchShortcut(chord("+", { ...mods, shiftKey: true }, "Equal"), platform)).toEqual(increase);
    expect(matchShortcut(chord("+", mods, "NumpadAdd"), platform)).toEqual(increase);
    expect(matchShortcut(chord("=", mods, "Equal"), platform)).toEqual(increase);
    expect(matchShortcut(chord("-", mods, "Minus"), platform)).toEqual({ type: "zoomTerminalFont", step: -1 });
    expect(matchShortcut(chord("_", { ...mods, shiftKey: true }, "Minus"), platform)).toBeNull();
    expect(matchShortcut(chord("+", { ...mods, altKey: true }, "NumpadAdd"), platform)).toBeNull();
    expect(matchShortcut(chord("-", {}, "Minus"), platform)).toBeNull();
    expect(shortcutLabel("terminalZoomIn", platform)).toBe(prefix + "+");
    expect(shortcutLabel("terminalZoomOut", platform)).toBe(prefix + "-");
  });
});

describe("File panel history shortcuts", () => {
  it("leaves Alt+Left and Alt+Right available to the focused panel", () => {
    const back = chord("ArrowLeft", { altKey: true });
    const forward = chord("ArrowRight", { altKey: true });
    expect(matchFileHistoryShortcut(back)).toBe("fileBack");
    expect(matchFileHistoryShortcut(forward)).toBe("fileForward");
    expect(matchFileHistoryShortcut(chord("ArrowLeft", { altKey: true, shiftKey: true }))).toBeNull();
    for (const platform of ["mac", "other"] as const) {
      expect(matchShortcut(back, platform, "app")).toBeNull();
      expect(matchShortcut(forward, platform, "terminal")).toBeNull();
      expect(matchTerminalShortcut(back, platform)).toBeNull();
      expect(matchTerminalShortcut(forward, platform)).toBeNull();
    }
    expect(shortcutLabel("fileBack", "mac")).toBe("⌥←");
    expect(shortcutLabel("fileForward", "other")).toBe("Alt+→");
  });
});

describe("File panel Terminal path shortcuts", () => {
  it("inserts the selection's paths with Cmd/Ctrl+Enter and cds with Cmd/Ctrl+Alt+Enter, no window shortcut taking them", () => {
    const cases = [["mac", { metaKey: true }, "⌘Enter", "⌥⌘Enter"], ["other", { ctrlKey: true }, "Ctrl+Enter", "Ctrl+Alt+Enter"]] as const;
    for (const [platform, mod, insertLabel, cdLabel] of cases) {
      const insert = chord("Enter", mod);
      const cd = chord("Enter", { ...mod, altKey: true });
      expect(matchFileTerminalShortcut(insert, platform)).toBe("fileInsertPath");
      expect(matchFileTerminalShortcut(cd, platform)).toBe("fileTerminalCd");
      expect(matchFileTerminalShortcut(chord("Enter"), platform)).toBeNull();
      expect(matchFileTerminalShortcut(chord("Enter", { ...mod, shiftKey: true }), platform)).toBeNull();
      for (const key of [insert, cd]) {
        expect(matchShortcut(key, platform, "app")).toBeNull();
        expect(matchTerminalShortcut(key, platform)).toBeNull();
      }
      expect(shortcutLabel("fileInsertPath", platform)).toBe(insertLabel);
      expect(shortcutLabel("fileTerminalCd", platform)).toBe(cdLabel);
    }
  });
});

describe("File panel preview shortcut", () => {
  it("toggles the preview with Cmd+Y on macOS and Alt+P elsewhere, no window or Terminal shortcut taking it", () => {
    const cases = [["mac", chord("y", { metaKey: true }), "⌘Y"], ["other", chord("p", { altKey: true }), "Alt+P"]] as const;
    for (const [platform, key, label] of cases) {
      expect(matchFilePreviewShortcut(key, platform)).toBe("filePreview");
      expect(matchFilePreviewShortcut({ ...key, shiftKey: true }, platform)).toBeNull();
      expect(matchShortcut(key, platform, "app")).toBeNull();
      expect(matchTerminalShortcut(key, platform)).toBeNull();
      expect(shortcutLabel("filePreview", platform)).toBe(label);
    }
  });
});

it("opens a new Window with a platform shortcut even from a focused Terminal", () => {
  expect(matchShortcut(chord("n", { metaKey: true }), "mac", "terminal")).toEqual({ type: "newWindow" });
  expect(matchShortcut(chord("N", { ctrlKey: true, altKey: true, shiftKey: true }), "other", "terminal")).toEqual({ type: "newWindow" });
});

describe("the command palette chord", () => {
  const palette = { type: "openPalette" };

  it("is ⌘K on macOS, even while a Terminal has focus", () => {
    expect(matchShortcut(chord("k", { metaKey: true }), "mac", "terminal")).toEqual(palette);
    expect(matchShortcut(chord("k", { metaKey: true }), "mac", "app")).toEqual(palette);
    expect(shortcutLabel("commandPalette", "mac")).toBe("⌘K");
  });

  it("is Ctrl+Shift+K elsewhere; plain Ctrl+K opens it only outside a Terminal, where readline's kill-line wins", () => {
    expect(matchShortcut(chord("K", { ctrlKey: true, shiftKey: true }), "other", "terminal")).toEqual(palette);
    expect(matchShortcut(chord("k", { ctrlKey: true }), "other", "app")).toEqual(palette);
    expect(matchShortcut(chord("k", { ctrlKey: true }), "other", "terminal")).toBeNull();
    expect(shortcutLabel("commandPalette", "other")).toBe("Ctrl+Shift+K");
  });
});

describe("keys a focused Terminal keeps (vim, tmux, emacs)", () => {
  const letters = "abcdefghijklmnopqrstuvwxyz".split("");
  const terminalChords: [string, KeyChord][] = [
    ...letters.map((l): [string, KeyChord] => [`Ctrl+${l}`, chord(l, { ctrlKey: true })]),
    ...letters.map((l): [string, KeyChord] => [`Alt+${l}`, chord(l, { altKey: true })]),
    ...letters.map((l): [string, KeyChord] => [`Ctrl+Alt+${l}`, chord(l, { ctrlKey: true, altKey: true })]),
    ["Ctrl+[", chord("[", { ctrlKey: true }, "BracketLeft")],
    ["Ctrl+]", chord("]", { ctrlKey: true }, "BracketRight")],
    ["Ctrl+Space", chord(" ", { ctrlKey: true }, "Space")],
    ["Ctrl+\\", chord("\\", { ctrlKey: true }, "Backslash")],
    ["Ctrl+/", chord("/", { ctrlKey: true }, "Slash")],
    ["Escape", chord("Escape")],
    ["Tab", chord("Tab")],
    ["Shift+Tab", chord("Tab", { shiftKey: true })],
    // mc, htop and byobu menus.
    ...Array.from({ length: 12 }, (_, i): [string, KeyChord] => [`F${i + 1}`, chord(`F${i + 1}`)]),
  ];

  for (const platform of ["mac", "other"] as const) {
    it(`all reach the remote on ${platform}`, () => {
      const taken = terminalChords.filter(([, c]) =>
        matchShortcut(c, platform, "terminal") !== null || matchUnclaimedShortcut(c, platform, "terminal") !== null).map(([n]) => n);
      expect(taken).toEqual([]);
    });
  }
});

describe("Settings shortcut", () => {
  const settings = { type: "openSettings" };

  it("is Cmd+, on macOS, even from a Terminal", () => {
    expect(matchShortcut(chord(",", { metaKey: true }, "Comma"), "mac", "terminal")).toEqual(settings);
    expect(matchShortcut(chord(",", { ctrlKey: true }, "Comma"), "mac", "app")).toBeNull();
    expect(shortcutLabel("settings", "mac")).toBe("⌘,");
  });

  it("is Ctrl+Shift+, elsewhere, leaving Ctrl+, to the shell", () => {
    expect(matchShortcut(chord("<", { ctrlKey: true, shiftKey: true }, "Comma"), "other", "terminal")).toEqual(settings);
    expect(matchShortcut(chord(",", { ctrlKey: true }, "Comma"), "other", "terminal")).toBeNull();
    expect(shortcutLabel("settings", "other")).toBe("Ctrl+Shift+,");
  });
});

describe("matchTerminalShortcut", () => {
  it("finds in the Terminal with Cmd+F on macOS", () => {
    expect(matchTerminalShortcut(chord("f", { metaKey: true }), "mac")).toBe("find");
    expect(matchTerminalShortcut(chord("f", { ctrlKey: true }), "mac")).toBeNull();
  });

  it("finds with Ctrl+Shift+F elsewhere, leaving Ctrl+F to the shell", () => {
    expect(matchTerminalShortcut(chord("F", { ctrlKey: true, shiftKey: true }), "other")).toBe("find");
    expect(matchTerminalShortcut(chord("f", { ctrlKey: true }), "other")).toBeNull();
  });

  it("is not a window-wide shortcut", () => {
    expect(matchShortcut(chord("f", { metaKey: true }), "mac", "app")).toBeNull();
  });
});

describe("Paste selection", () => {
  it("is Cmd+Shift+V on macOS and Ctrl+Alt+Shift+V elsewhere, leaving Ctrl+Shift+V to the clipboard paste", () => {
    expect(matchTerminalShortcut(chord("V", { metaKey: true, shiftKey: true }), "mac")).toBe("pasteSelection");
    expect(matchTerminalShortcut(chord("V", { ctrlKey: true, altKey: true, shiftKey: true }), "other")).toBe("pasteSelection");
    expect(matchTerminalShortcut(chord("V", { ctrlKey: true, shiftKey: true }), "other")).toBeNull();
    expect(matchTerminalShortcut(chord("v", { ctrlKey: true }), "other")).toBeNull();
    expect(shortcutLabel("pasteSelection", "mac")).toBe("⇧⌘V");
    expect(shortcutLabel("pasteSelection", "other")).toBe("Ctrl+Alt+Shift+V");
  });
});

describe("Screen select", () => {
  it("is Cmd+Shift+Space on macOS and Ctrl+Shift+Space elsewhere, leaving Ctrl+Space to the completion list", () => {
    expect(matchTerminalShortcut(chord(" ", { metaKey: true, shiftKey: true }, "Space"), "mac")).toBe("screenSelect");
    expect(matchTerminalShortcut(chord(" ", { ctrlKey: true, shiftKey: true }, "Space"), "other")).toBe("screenSelect");
    expect(matchTerminalShortcut(chord(" ", { ctrlKey: true }, "Space"), "other")).toBe("completionList");
    expect(shortcutLabel("screenSelect", "mac")).toBe("⇧⌘Space");
    expect(shortcutLabel("screenSelect", "other")).toBe("Ctrl+Shift+Space");
  });
});

describe("Browse mode", () => {
  it("is Cmd+Shift+M on macOS and Ctrl+Shift+M elsewhere", () => {
    expect(matchTerminalShortcut(chord("M", { metaKey: true, shiftKey: true }, "KeyM"), "mac")).toBe("browseMode");
    expect(matchTerminalShortcut(chord("M", { ctrlKey: true, shiftKey: true }, "KeyM"), "other")).toBe("browseMode");
    expect(shortcutLabel("browseMode", "mac")).toBe("⇧⌘M");
    expect(shortcutLabel("browseMode", "other")).toBe("Ctrl+Shift+M");
  });
});

describe("Command mark shortcuts", () => {
  const arrow = (key: "ArrowUp" | "ArrowDown", mods: Partial<Omit<KeyChord, "key" | "code">>) => chord(key, mods, key);

  it("jump between commands with Cmd+Up/Down on macOS, selecting with Shift", () => {
    expect(matchTerminalShortcut(arrow("ArrowUp", { metaKey: true }), "mac")).toBe("previousCommand");
    expect(matchTerminalShortcut(arrow("ArrowDown", { metaKey: true }), "mac")).toBe("nextCommand");
    expect(matchTerminalShortcut(arrow("ArrowUp", { metaKey: true, shiftKey: true }), "mac")).toBe("selectToPreviousCommand");
    expect(matchTerminalShortcut(arrow("ArrowDown", { metaKey: true, shiftKey: true }), "mac")).toBe("selectToNextCommand");
    expect(matchTerminalShortcut(chord("A", { metaKey: true, shiftKey: true }), "mac")).toBe("selectCommandOutput");
    expect(matchTerminalShortcut(chord("C", { metaKey: true, shiftKey: true }), "mac")).toBe("copyCommandOutput");
  });

  it("jump with Ctrl+Up/Down elsewhere, leaving plain arrows and Ctrl+letters to the shell", () => {
    expect(matchTerminalShortcut(arrow("ArrowUp", { ctrlKey: true }), "other")).toBe("previousCommand");
    expect(matchTerminalShortcut(arrow("ArrowDown", { ctrlKey: true }), "other")).toBe("nextCommand");
    expect(matchTerminalShortcut(arrow("ArrowUp", { ctrlKey: true, shiftKey: true }), "other")).toBe("selectToPreviousCommand");
    expect(matchTerminalShortcut(arrow("ArrowDown", { ctrlKey: true, shiftKey: true }), "other")).toBe("selectToNextCommand");
    expect(matchTerminalShortcut(chord("A", { ctrlKey: true, shiftKey: true }), "other")).toBe("selectCommandOutput");
    expect(matchTerminalShortcut(chord("C", { ctrlKey: true, altKey: true, shiftKey: true }), "other")).toBe("copyCommandOutput");
    expect(matchTerminalShortcut(arrow("ArrowUp", {}), "other")).toBeNull();
    expect(matchTerminalShortcut(chord("a", { ctrlKey: true }), "other")).toBeNull();
    expect(matchTerminalShortcut(chord("C", { ctrlKey: true, shiftKey: true }), "other")).toBeNull();
  });

  it("can be rebound", () => {
    const rebound = editShortcut("mac", {}, "previousCommand", { code: "KeyP", key: "p", mods: ["meta", "alt"] });
    if (!("overrides" in rebound)) throw new Error("unexpected conflict");
    const resolved = resolveShortcuts("mac", rebound.overrides);
    expect(matchTerminalShortcut(chord("p", { metaKey: true, altKey: true }), resolved)).toBe("previousCommand");
    expect(matchTerminalShortcut(arrow("ArrowUp", { metaKey: true }), resolved)).toBeNull();
    expect(shortcutLabel("previousCommand", resolved)).toBe("⌥⌘P");
  });
});

describe("Rename tab", () => {
  const f2 = chord("F2");
  const rename = { type: "renameTab" };

  it("is F2 once the key reaches the window unhandled, outside a Terminal", () => {
    for (const platform of ["mac", "other"] as const) {
      expect(matchUnclaimedShortcut(f2, platform, "app")).toEqual(rename);
      expect(matchUnclaimedShortcut(f2, platform, "terminal")).toBeNull();
      // Before the focused element had its turn: the File panel and the Host list rename their selection with F2.
      expect(matchShortcut(f2, platform, "app")).toBeNull();
      expect(matchUnclaimedShortcut(chord("F2", { shiftKey: true }), platform, "app")).toBeNull();
    }
    expect(shortcutLabel("renameTab", "mac")).toBe("F2");
  });

  it("takes no other shortcut's place in the unclaimed pass", () => {
    expect(matchUnclaimedShortcut(chord("t", { metaKey: true }), "mac", "app")).toBeNull();
  });

  it("can be rebound, and another action rebound onto F2 reports it", () => {
    const proposed = { code: "F2", key: "F2", mods: [] } as const;
    expect(editShortcut("mac", {}, "newTab", proposed)).toEqual({ conflicts: ["renameTab"] });
    const rebound = editShortcut("other", {}, "renameTab", { code: "KeyR", key: "R", mods: ["ctrl", "shift"] });
    if (!("overrides" in rebound)) throw new Error("unexpected conflict");
    const resolved = resolveShortcuts("other", rebound.overrides);
    expect(matchUnclaimedShortcut(chord("R", { ctrlKey: true, shiftKey: true }), resolved, "app")).toEqual(rename);
    // Still only outside a Terminal.
    expect(matchUnclaimedShortcut(chord("R", { ctrlKey: true, shiftKey: true }), resolved, "terminal")).toBeNull();
    expect(matchUnclaimedShortcut(f2, resolved, "app")).toBeNull();
  });
});

describe("two-stroke shortcuts", () => {
  const leaderK = { code: "KeyK", key: "k", mods: ["meta"] } as const;
  const twoStroke = (code: string, key: string, mods: Modifier[] = []) => ({ ...leaderK, then: { code, key, mods } });
  const step = (sequence: KeySequence | null, c: KeyChord & { repeat?: boolean }, source: ResolvedShortcuts, focus: KeyFocus = "terminal") =>
    stepShortcut(sequence, c, source, focus);

  it("waits after the leader and runs the shortcut on the second key", () => {
    const table = resolveShortcuts("mac", { commandPalette: { code: "KeyP", key: "p", mods: ["meta", "shift"] }, newTab: twoStroke("KeyT", "t") });
    const leader = step(null, chord("k", { metaKey: true }), table);
    expect(leader.take).toBe(true);
    expect(leader.command).toBeUndefined();
    expect(leader.sequence).not.toBeNull();
    expect(sequenceLabel(leader.sequence, table)).toBe("⌘K");
    const second = step(leader.sequence, chord("t"), table);
    expect(second).toMatchObject({ take: true, command: { type: "newTab" } });
    expect(sequenceLabel(second.sequence, table)).toBeUndefined();
  });

  const table = resolveShortcuts("mac", { newTab: twoStroke("KeyT", "t"), closePane: twoStroke("KeyW", "w") });
  const afterLeader = () => step(null, chord("k", { metaKey: true }), table).sequence;

  it("takes Esc and any other second key without running anything or reaching the shell", () => {
    for (const second of [chord("Escape"), chord("x"), chord("t", { altKey: true })]) {
      expect(step(afterLeader(), second, table)).toEqual({ take: true, sequence: null });
    }
  });

  it("keeps waiting through a modifier on its own and the leader's auto-repeat", () => {
    const waiting = afterLeader();
    expect(step(waiting, chord("Shift", { shiftKey: true }, "ShiftLeft"), table)).toEqual({ take: true, sequence: waiting });
    expect(step(waiting, { ...chord("k", { metaKey: true }), repeat: true }, table)).toEqual({ take: true, sequence: waiting });
  });

  it("takes the second key while the leader's modifiers are still held", () => {
    expect(step(afterLeader(), chord("w", { metaKey: true }), table).command).toEqual({ type: "closePane" });
  });

  it("swallows the second key's auto-repeat until it is released", () => {
    const ran = step(afterLeader(), chord("t"), table);
    const held = { ...chord("t"), repeat: true };
    expect(step(ran.sequence, held, table)).toEqual({ take: true, sequence: ran.sequence });
    const released = releaseShortcutKey(ran.sequence, "KeyT");
    expect(released).toBeNull();
    expect(step(released, held, table)).toEqual({ take: false, sequence: null });
    // A different key after a finished shortcut goes on as usual.
    expect(step(ran.sequence, chord("x"), table)).toEqual({ take: false, sequence: null });
  });

  it("leaves a two-stroke shortcut out of single-chord matching", () => {
    expect(matchShortcut(chord("k", { metaKey: true }), table)).toBeNull();
    expect(matchShortcut(chord("t"), table)).toBeNull();
  });

  it("waits only as long as the timeouts allow", () => {
    expect(sequenceTimeout(afterLeader())).toBe(leaderTimeout);
    expect(sequenceTimeout(step(afterLeader(), chord("t"), table).sequence)).toBeUndefined();
    expect(leaderTimeout).toBe(2000);
  });

  it("matches an app-only leader only outside a Terminal", () => {
    const appOnly = resolveShortcuts("other", { renameTab: { code: "KeyG", key: "g", mods: ["ctrl", "alt"], then: { code: "KeyR", key: "r", mods: [] } } });
    const leader = chord("g", { ctrlKey: true, altKey: true });
    expect(stepShortcut(null, leader, appOnly, "terminal")).toEqual({ take: false, sequence: null });
    const waiting = stepShortcut(null, leader, appOnly, "app").sequence;
    // Claimed before the focused element: no longer waits for F2 to go unhandled.
    expect(stepShortcut(waiting, chord("r"), appOnly, "app").command).toEqual({ type: "renameTab" });
  });

  it("writes the leader then the second key", () => {
    expect(shortcutLabel("newTab", table)).toBe("⌘K T");
    expect(shortcutLabels("closePane", table)).toEqual(["⌘K W"]);
  });
});

describe("two-stroke shortcut conflicts", () => {
  const leader = { code: "KeyK", key: "k", mods: ["meta"] } as const;
  const then = (code: string, key: string) => ({ ...leader, then: { code, key, mods: [] } });

  it("reports a prefix conflict between a single chord and another shortcut's leader, both ways", () => {
    // ⌘K is the Command palette.
    expect(editShortcut("mac", {}, "newTab", then("KeyT", "t"))).toEqual({ conflicts: ["commandPalette"] });
    const replaced = editShortcut("mac", {}, "newTab", then("KeyT", "t"), true);
    if (!("overrides" in replaced)) throw new Error("expected overrides");
    expect(editShortcut("mac", replaced.overrides, "settings", leader)).toEqual({ conflicts: ["newTab"] });
  });

  it("lets two-stroke shortcuts share a leader with different second keys, not the same one", () => {
    const overrides = { commandPalette: null, newTab: then("KeyT", "t") };
    expect(editShortcut("mac", overrides, "closePane", then("KeyW", "w"))).toEqual({ overrides: { ...overrides, closePane: then("KeyW", "w") } });
    expect(editShortcut("mac", overrides, "closePane", then("KeyT", "t"))).toEqual({ conflicts: ["newTab"] });
  });

  it("keeps two strokes only for window-wide shortcuts", () => {
    expect(takesSecondStroke("newTab", "mac")).toBe(true);
    expect(takesSecondStroke("find", "mac")).toBe(false);
    const resolved = resolveShortcuts("mac", { commandPalette: null, find: then("KeyF", "f") });
    expect(shortcutLabel("find", resolved)).toBe("⌘F");
  });

  it("reads saved two-stroke shortcuts and drops a broken second key", () => {
    expect(parseShortcutOverrides({ newTab: then("KeyT", "t"), closePane: { ...leader, then: { code: "KeyW" } } }))
      .toEqual({ newTab: then("KeyT", "t") });
    const resolved = resolveShortcuts("mac", { commandPalette: null, newTab: { ...leader, then: { code: "Escape", key: "Escape", mods: [] } } });
    expect(shortcutLabel("newTab", resolved)).toBe("⌘T");
  });

  it("records the second key with or without modifiers, never Esc", () => {
    expect(captureSecondStroke(chord("Shift", { shiftKey: true }, "ShiftLeft"))).toBeNull();
    expect(captureSecondStroke(chord("t"))).toEqual({ stroke: { code: "KeyT", key: "t", mods: [] } });
    expect(captureSecondStroke(chord("%", { shiftKey: true }, "Digit5"))).toEqual({ stroke: { code: "Digit5", key: "%", mods: ["shift"] } });
    expect(captureSecondStroke(chord("Escape"))).toEqual({ issue: "unsupportedKey" });
  });

  it.each(["mac", "other"] as const)("never occur in the default table on %s", (platform) => {
    for (const name of shortcutNames) expect(editShortcut(platform, {}, name, undefined)).toEqual({ overrides: {} });
  });
});


describe("the global hotkey", () => {
  it("records one chord with Ctrl, Alt or the system key", () => {
    expect(captureGlobalShortcut(chord(" ", { altKey: true }, "Space"))).toEqual({ chord: { code: "Space", key: " ", mods: ["alt"] } });
    expect(captureGlobalShortcut(chord("`", { ctrlKey: true }, "Backquote"))).toEqual({ chord: { code: "Backquote", key: "`", mods: ["ctrl"] } });
    expect(captureGlobalShortcut(chord("t", { ctrlKey: true, shiftKey: true }))).toEqual({ chord: { code: "KeyT", key: "t", mods: ["ctrl", "shift"] } });
    expect(captureGlobalShortcut(chord("F5", { metaKey: true }))).toEqual({ chord: { code: "F5", key: "F5", mods: ["meta"] } });
  });

  it("refuses keys other apps type with or use for their commands", () => {
    expect(captureGlobalShortcut(chord("F5"))).toEqual({ issue: "globalMissingModifier" });
    expect(captureGlobalShortcut(chord("T", { shiftKey: true }))).toEqual({ issue: "globalMissingModifier" });
    expect(captureGlobalShortcut(chord("c", { ctrlKey: true }))).toEqual({ issue: "globalTypingKey" });
    expect(captureGlobalShortcut(chord("c", { metaKey: true }))).toEqual({ issue: "globalTypingKey" });
    expect(captureGlobalShortcut(chord("1", { altKey: true }, "Digit1"))).toEqual({ issue: "globalTypingKey" });
    expect(captureGlobalShortcut(chord("Dead", { altKey: true }, "KeyE"))).toEqual({ issue: "unsupportedKey" });
    expect(captureGlobalShortcut(chord("Alt", { altKey: true }, "AltLeft"))).toBeNull();
  });

  it("reads back only a saved chord", () => {
    expect(parseGlobalShortcut({ code: "Space", key: " ", mods: ["alt"] })).toEqual({ code: "Space", key: " ", mods: ["alt"] });
    expect(parseGlobalShortcut({ code: "Space", key: " ", mods: ["hyper"] })).toBeNull();
    expect(parseGlobalShortcut("Alt+Space")).toBeNull();
    expect(parseGlobalShortcut(null)).toBeNull();
  });

  it("names the in-app shortcuts on the same keys, two-stroke leaders included", () => {
    const table = resolveShortcuts("other", {});
    expect(shortcutsUnderGlobal({ code: "KeyK", key: "K", mods: ["ctrl", "shift"] }, table)).toEqual(["commandPalette"]);
    expect(shortcutsUnderGlobal({ code: "KeyS", key: "S", mods: ["ctrl", "shift"] }, table)).toEqual([
      "resizePaneLeft", "resizePaneRight", "resizePaneUp", "resizePaneDown",
    ]);
    expect(shortcutsUnderGlobal({ code: "Space", key: " ", mods: ["alt"] }, table)).toEqual([]);
  });
});
