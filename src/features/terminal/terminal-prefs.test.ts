import { describe, expect, it } from "vitest";
import sample from "@/theme/fixtures/sample.itermcolors?raw";
import { parseItermColors } from "@/theme/iterm-colors";
import { openSettings, type SettingsBackend } from "@/lib/storage";
import { defaultTerminalPrefs, defaultTitleTemplate, normalizeTerminalPrefs, terminalSetting } from "./terminal-prefs";

function memoryBackend(initial: Record<string, unknown> = {}): SettingsBackend & { file: Record<string, unknown> } {
  const file = structuredClone(initial);
  return {
    file,
    load: () => Promise.resolve(structuredClone(file)),
    save: (section, value) => {
      file[section] = structuredClone(value);
      return Promise.resolve();
    },
  };
}

describe("terminal preferences", () => {
  it("defaults to the Terminal font, app theme, copy on select, and the right-click menu", async () => {
    const prefs = (await openSettings(memoryBackend())).get(terminalSetting);
    expect(prefs).toEqual(defaultTerminalPrefs);
    expect(prefs.fontSize).toBe(13);
    expect(prefs.fontFamily).toContain("monospace");
    expect(prefs.ligatures).toBe(false);
    expect(prefs.inlineImages).toBe(true);
    expect(prefs.colorScheme).toBe("app");
    expect(prefs.bell).toBe("none");
    expect(prefs.copyOnSelect).toBe(true);
    expect(prefs.rightClick).toBe("menu");
    expect(prefs.linkOpen).toBe("click");
    expect(prefs.clipboardWrites).toBe("focused");
    expect(prefs.pasteImages).toBe(false);
    expect(prefs.shellIntegration).toBe(true);
    expect(prefs.commandHistory).toBe(false);
    expect(prefs.inlineSuggestions).toBe(true);
    expect(prefs.completionList).toBe(false);
    expect(prefs.localShell).toBeNull();
    expect(prefs.autoLog).toBe(false);
    expect(prefs.showLatency).toBe(false);
    expect(prefs.logDirectory).toBeNull();
    expect(prefs.logNameTemplate).toBe("{host}-{date}-{time}");
    expect(prefs.logTimestamps).toBe(false);
    expect(prefs.logRetentionDays).toBe(0);
    expect(prefs.logRetentionMiB).toBe(0);
    expect(prefs.confirmMultilinePaste).toBe(true);
    expect(prefs.confirmDangerousCommands).toBe(true);
    expect(prefs.commandDecorations).toBe(true);
    expect(prefs.stickyCommand).toBe(true);
    expect(prefs.commandRange).toBe(true);
    expect(prefs.commandFixes).toBe(true);
    expect(prefs.exitBehavior).toBe("keep");
    expect(prefs.optionAsMeta).toBe(false);
    expect(prefs.ctrlCCopies).toBe(false);
    expect(prefs.stickyCommandExclude).toEqual(expect.arrayContaining(["clear", "less", "man", "vim"]));
  });

  it.each([[false, "menu"], [true, "paste"]] as const)(
    "turns the old right-click paste switch %s into the %s right-click action",
    async (rightClickPaste, rightClick) => {
      const backend = memoryBackend({ terminal: { rightClickPaste } });
      const prefs = (await openSettings(backend)).get(terminalSetting);
      expect(prefs.rightClick).toBe(rightClick);
      expect(prefs).not.toHaveProperty("rightClickPaste");
    },
  );

  it.each(["menu", "paste", "copyOrPaste", "none"] as const)("keeps the %s right-click action over the old switch", async (rightClick) => {
    const backend = memoryBackend({ terminal: { rightClick, rightClickPaste: true } });
    expect((await openSettings(backend)).get(terminalSetting).rightClick).toBe(rightClick);
  });

  it("asks what a file dropped on a remote Terminal is for until a choice is remembered", async () => {
    expect((await openSettings(memoryBackend())).get(terminalSetting).remoteFileDrop).toBe("ask");
    for (const remoteFileDrop of ["ask", "upload", "path"] as const) {
      expect((await openSettings(memoryBackend({ terminal: { remoteFileDrop } }))).get(terminalSetting).remoteFileDrop).toBe(remoteFileDrop);
    }
    expect((await openSettings(memoryBackend({ terminal: { remoteFileDrop: "copy" } }))).get(terminalSetting).remoteFileDrop).toBe("ask");
  });

  it("repairs an unknown right-click action", async () => {
    expect((await openSettings(memoryBackend({ terminal: { rightClick: "open" } }))).get(terminalSetting).rightClick).toBe("menu");
  });

  it("keeps Option as Meta when it was turned on and repairs a damaged value", async () => {
    expect((await openSettings(memoryBackend({ terminal: { optionAsMeta: true } }))).get(terminalSetting).optionAsMeta).toBe(true);
    expect((await openSettings(memoryBackend({ terminal: { optionAsMeta: "yes" } }))).get(terminalSetting).optionAsMeta).toBe(false);
  });

  it("keeps Ctrl+C copying when it was turned on and repairs a damaged value", async () => {
    expect((await openSettings(memoryBackend({ terminal: { ctrlCCopies: true } }))).get(terminalSetting).ctrlCCopies).toBe(true);
    expect((await openSettings(memoryBackend({ terminal: { ctrlCCopies: 1 } }))).get(terminalSetting).ctrlCCopies).toBe(false);
  });

  it("shows the size while resizing and hides the pointer while typing until turned off", async () => {
    const fresh = (await openSettings(memoryBackend())).get(terminalSetting);
    expect([fresh.sizeOverlay, fresh.hidePointerWhileTyping]).toEqual([true, true]);
    const off = (await openSettings(memoryBackend({ terminal: { sizeOverlay: false, hidePointerWhileTyping: false } }))).get(terminalSetting);
    expect([off.sizeOverlay, off.hidePointerWhileTyping]).toEqual([false, false]);
    const damaged = (await openSettings(memoryBackend({ terminal: { sizeOverlay: "no", hidePointerWhileTyping: 0 } }))).get(terminalSetting);
    expect([damaged.sizeOverlay, damaged.hidePointerWhileTyping]).toEqual([true, true]);
  });

  it("keeps Local echo off until it is set to Auto or On, and repairs a damaged value", async () => {
    expect((await openSettings(memoryBackend())).get(terminalSetting).localEcho).toBe("off");
    expect((await openSettings(memoryBackend({ terminal: { localEcho: "auto" } }))).get(terminalSetting).localEcho).toBe("auto");
    expect((await openSettings(memoryBackend({ terminal: { localEcho: "on" } }))).get(terminalSetting).localEcho).toBe("on");
    expect((await openSettings(memoryBackend({ terminal: { localEcho: true } }))).get(terminalSetting).localEcho).toBe("off");
  });

  it("keeps the time column off until it is set to the time of day or the time since a command, and repairs a damaged value", async () => {
    expect((await openSettings(memoryBackend())).get(terminalSetting).timeColumn).toBe("off");
    expect((await openSettings(memoryBackend({ terminal: { timeColumn: "clock" } }))).get(terminalSetting).timeColumn).toBe("clock");
    expect((await openSettings(memoryBackend({ terminal: { timeColumn: "sinceCommand" } }))).get(terminalSetting).timeColumn).toBe("sinceCommand");
    expect((await openSettings(memoryBackend({ terminal: { timeColumn: true } }))).get(terminalSetting).timeColumn).toBe("off");
  });

  it("looks for URLs, paths, IP addresses, hashes and UUIDs on the screen until told otherwise", async () => {
    const fresh = (await openSettings(memoryBackend())).get(terminalSetting);
    expect(fresh.screenSelectKinds).toEqual(["url", "path", "ip", "hash", "uuid"]);
    expect(fresh.screenSelectPattern).toBe("");
    const saved = (await openSettings(memoryBackend({
      terminal: { screenSelectKinds: ["number", "url", "number", "bogus"], screenSelectPattern: "[A-Z]+-\\d+" },
    }))).get(terminalSetting);
    expect(saved.screenSelectKinds).toEqual(["url", "number"]);
    expect(saved.screenSelectPattern).toBe("[A-Z]+-\\d+");
    const damaged = normalizeTerminalPrefs({ screenSelectKinds: "url", screenSelectPattern: "(" });
    expect(damaged.screenSelectKinds).toEqual(["url", "path", "ip", "hash", "uuid"]);
    expect(damaged.screenSelectPattern).toBe("");
  });

  it("survives a restart", async () => {
    const backend = memoryBackend();
    const palette = parseItermColors(sample)!;
    const changed = {
      fontFamily: '"Fira Code", monospace',
      fontSize: 15,
      fontWeight: 600,
      lineHeight: 1.45,
      letterSpacing: 2,
      cursorStyle: "bar" as const,
      cursorBlink: false,
      wordSeparator: " ,./",
      titleSource: "template" as const,
      titleTemplate: "{host}: {dir}",
      bell: "sound" as const,
      ligatures: true,
      inlineImages: false,
      colorScheme: "imported:sample" as const,
      importedSchemes: [{ id: "imported:sample" as const, name: "Sample", palette }],
      highlighting: {
        builtIn: false,
        builtInRules: {
          errors: true, warnings: false, failures: true, successes: true, info: true, debug: false, ipv4: true, mac: true, url: false,
        },
        rules: [{ id: "job", pattern: "job \\d+", kind: "regex" as const, hue: "magenta" as const, enabled: true }],
      },
      copyOnSelect: false,
      optionAsMeta: true,
      ctrlCCopies: true,
      rightClick: "copyOrPaste" as const,
      linkOpen: "modifierClick" as const,
      clipboardWrites: "always" as const,
      pasteImages: true,
      remoteFileDrop: "path" as const,
      shellIntegration: false,
      commandHistory: true,
      commandHistoryDays: 90,
      inlineSuggestions: false,
      completionList: true,
      localShell: "/bin/zsh",
      autoLog: true,
      showLatency: true,
      logDirectory: "/tmp/my Terminal logs",
      logNameTemplate: "{address} {date}-{seq}",
      logTimestamps: true,
      logRetentionDays: 30,
      logRetentionMiB: 2048,
      confirmMultilinePaste: false,
      confirmDangerousCommands: false,
      commandDecorations: false,
      stickyCommand: false,
      commandRange: false,
      commandFixes: false,
      exitBehavior: "userExit" as const,
      stickyCommandExclude: ["tail", "journalctl"],
      searchCaseSensitive: true,
      searchWholeWord: true,
      searchRegex: true,
      screenSelectKinds: ["url", "number"] as const,
      screenSelectPattern: "JIRA-\\d+",
      sizeOverlay: false,
      hidePointerWhileTyping: false,
      localEcho: "auto" as const,
      timeColumn: "sinceCommand" as const,
    };
    (await openSettings(backend)).set(terminalSetting, changed);
    expect(backend.file.terminal).toEqual(changed);
    expect((await openSettings(backend)).get(terminalSetting)).toEqual(changed);
  });

  it("repairs log naming and retention to what the core reads", () => {
    const repaired = normalizeTerminalPrefs({
      logNameTemplate: "  ",
      logTimestamps: "yes",
      logRetentionDays: -3,
      logRetentionMiB: 12.6,
    });
    expect(repaired.logNameTemplate).toBe("{host}-{date}-{time}");
    expect(repaired.logTimestamps).toBe(false);
    expect(repaired.logRetentionDays).toBe(0);
    expect(repaired.logRetentionMiB).toBe(13);
    expect(normalizeTerminalPrefs({ logNameTemplate: "{host}\n{seq}", logRetentionDays: 99999 }))
      .toMatchObject({ logNameTemplate: "{host}{seq}", logRetentionDays: 3650 });
  });

  it("repairs invalid appearance preferences while preserving valid separator spaces and typography", () => {
    expect(normalizeTerminalPrefs({
      fontWeight: 950,
      lineHeight: 0.5,
      letterSpacing: 2.7,
      cursorStyle: "circle",
      cursorBlink: "off",
      wordSeparator: " ,./ ",
      titleSource: "directory",
      titleTemplate: "  ",
      bell: "both",
      exitBehavior: "close",
      linkOpen: "doubleClick",
      clipboardWrites: "read",
    })).toMatchObject({
      exitBehavior: "keep",
      linkOpen: "click",
      clipboardWrites: "focused",
      fontWeight: 900,
      lineHeight: 1,
      letterSpacing: 3,
      cursorStyle: "block",
      cursorBlink: true,
      wordSeparator: " ,./ ",
      titleSource: "shell",
      titleTemplate: defaultTitleTemplate,
      bell: "none",
    });
    expect(normalizeTerminalPrefs({ titleTemplate: "{dir}\n{command}\u0007" }).titleTemplate).toBe("{dir}{command}");
    expect(normalizeTerminalPrefs({ titleTemplate: "x".repeat(300) }).titleTemplate).toHaveLength(200);
    expect(normalizeTerminalPrefs({
      fontWeight: "heavy",
      lineHeight: Infinity,
      letterSpacing: NaN,
      wordSeparator: "",
    })).toEqual(defaultTerminalPrefs);
  });

  it("keeps Command history a whole number of days within its bounds, a year by default", () => {
    expect(defaultTerminalPrefs.commandHistoryDays).toBe(365);
    expect(normalizeTerminalPrefs({ commandHistoryDays: 30.4 }).commandHistoryDays).toBe(30);
    expect(normalizeTerminalPrefs({ commandHistoryDays: 0 }).commandHistoryDays).toBe(1);
    expect(normalizeTerminalPrefs({ commandHistoryDays: 100_000 }).commandHistoryDays).toBe(3650);
    expect(normalizeTerminalPrefs({ commandHistoryDays: "forever" }).commandHistoryDays).toBe(365);
  });

  it("keeps the valid parts of a damaged or older saved value and defaults the rest", async () => {
    const backend = memoryBackend({
      terminal: {
        fontSize: 400,
        colorScheme: "neon",
        copyOnSelect: false,
        fontFamily: "",
        shellIntegration: "no",
        completionList: "yes",
        inlineImages: "off",
        commandDecorations: "hide",
      },
    });
    expect((await openSettings(backend)).get(terminalSetting)).toEqual({
      ...defaultTerminalPrefs,
      fontSize: 32,
      copyOnSelect: false,
      inlineImages: true,
    });
  });

  it("keeps the command names to leave unpinned as single words, once each", () => {
    expect(normalizeTerminalPrefs({ stickyCommandExclude: [" tail ", "tail", "", "two words", 7, "x\u0007"] }).stickyCommandExclude)
      .toEqual(["tail"]);
    expect(normalizeTerminalPrefs({ stickyCommandExclude: [] }).stickyCommandExclude).toEqual([]);
    expect(normalizeTerminalPrefs({ stickyCommandExclude: "less" }).stickyCommandExclude)
      .toEqual(defaultTerminalPrefs.stickyCommandExclude);
  });

  it("ignores a saved value that is not an object", async () => {
    const settings = await openSettings(memoryBackend({ terminal: "{oops" }));
    expect(settings.get(terminalSetting)).toEqual(defaultTerminalPrefs);
  });

  it("imports the preferences an earlier build kept in localStorage", async () => {
    const backend = memoryBackend();
    const data = new Map([["sshastra.terminal", JSON.stringify({ fontSize: 16, ligatures: true })]]);
    const legacy = { getItem: (k: string) => data.get(k) ?? null, removeItem: (k: string) => void data.delete(k) };
    const settings = await openSettings(backend, legacy);
    expect(settings.get(terminalSetting)).toEqual({ ...defaultTerminalPrefs, fontSize: 16, ligatures: true });
    expect(data.size).toBe(0);
  });
});
