import { defineSection, getSetting, setSetting } from "@/lib/storage";
import {
  isTerminalColorScheme,
  normalizeImportedTerminalSchemes,
  type ImportedTerminalScheme,
  type TerminalColorScheme,
} from "@/theme/terminal-themes";
import { defaultTerminalHighlighting, normalizeTerminalHighlighting, type TerminalHighlighting } from "./terminal-highlighting";
import { localEchoModes, type LocalEchoMode } from "./local-echo";
import type { OutputTimeFormat } from "./output-times";
import { defaultScreenSelectKinds, normalizeScreenSelectPattern, screenSelectKinds, type ScreenSelectKind } from "./screen-select";

/**
 * How every Terminal looks and behaves. The Settings tab edits these
 * (`features/settings/terminal-section.tsx`); terminals read them with `useTerminalPrefs()`; a Host may override `colorScheme`
 * (`Host.terminalScheme`).
 */
export interface TerminalPrefs {
  /** A CSS font-family list; the first installed font wins. */
  fontFamily: string;
  /** In px, `minFontSize` to `maxFontSize`. */
  fontSize: number;
  fontWeight: number;
  lineHeight: number;
  letterSpacing: number;
  cursorStyle: (typeof cursorStyles)[number];
  cursorBlink: boolean;
  /** Literal characters that separate words when selecting with the mouse. */
  wordSeparator: string;
  titleSource: TerminalTitleSource;
  /** The Terminal tab title in `template` mode (`evaluateTitleTemplate`). */
  titleTemplate: string;
  bell: (typeof terminalBellModes)[number];
  /** Draw programming ligatures (`->`, `!=`) when the font has them. */
  ligatures: boolean;
  colorScheme: TerminalColorScheme;
  importedSchemes: readonly ImportedTerminalScheme[];
  highlighting: TerminalHighlighting;
  /** Render SIXEL and iTerm2 images emitted by terminal programs. */
  inlineImages: boolean;
  /** Selecting text copies it to the clipboard. */
  copyOnSelect: boolean;
  /** macOS: Option types Meta (Esc + the key, `terminal-key-rules.ts`) instead of its own characters. */
  optionAsMeta: boolean;
  /**
   * Windows and Linux: Ctrl+C copies the selection when there is one (`terminal-key-rules.ts`);
   * with nothing selected it still interrupts.
   */
  ctrlCCopies: boolean;
  /**
   * What a right-click in a Terminal does (`XtermView`). A program that reports the mouse gets the
   * click instead, unless Shift is held (`xterm-mouse.ts`). Replaced the old `rightClickPaste` switch.
   */
  rightClick: TerminalRightClick;
  /** When programs may write the local clipboard with OSC 52 (`xterm-clipboard.ts`); they can never read it. */
  clipboardWrites: TerminalClipboardWrites;
  /** Whether a plain click opens a link, or only a click with Cmd (macOS) / Ctrl held (`linkClick`). */
  linkOpen: TerminalLinkOpen;
  /** Saves an image-only clipboard as a PNG and pastes its path. */
  pasteImages: boolean;
  /**
   * What files dropped on a remote Terminal do: ask each time (the dialog can remember the answer
   * here), upload them, or type their local paths (`RemoteTerminalView`).
   */
  remoteFileDrop: TerminalRemoteFileDrop;
  /**
   * Type the ShellIntegration hook into new remote bash/zsh shells so the File panel follows `cd`.
   * Read by the core too (`TerminalSettings`); applies to Terminals opened afterwards.
   */
  shellIntegration: boolean;
  /** Save Shell integration command lines on this device for each saved Host. */
  commandHistory: boolean;
  /** Forget a Command history line after this many days unused. Read by the core. */
  commandHistoryDays: number;
  /** Show a saved command's suffix at the shell prompt when Command history is enabled. */
  inlineSuggestions: boolean;
  completionList: boolean;
  /** The shell ID used by new Local terminals. Null selects the system default. */
  localShell: string | null;
  /** Log output from newly opened Terminals. Read by the core. */
  autoLog: boolean;
  /** Show the focused remote Terminal's Connection latency in the status bar. */
  showLatency: boolean;
  /** A user-selected directory for Terminal logs and Recordings. Null uses the app directory. */
  logDirectory: string | null;
  /**
   * The log file name template, evaluated by the core where the log is written (`log_file_name`):
   * `{host}`, `{address}`, `{date}`, `{time}`, `{seq}`, the same brace syntax as `titleTemplate`.
   */
  logNameTemplate: string;
  /** Start every log line with the time its output arrived. Read by the core. */
  logTimestamps: boolean;
  /** Remove logs last written more than this many days ago; 0 keeps them. Read by the core. */
  logRetentionDays: number;
  /** Remove the oldest logs while all together exceed this many MiB; 0 means no limit. Read by the core. */
  logRetentionMiB: number;
  /** Ask before pasting more than one line (`PasteConfirmDialog`), since a shell runs each as it arrives. */
  confirmMultilinePaste: boolean;
  /**
   * Ask before a Snippet or a timed send types a command from the fixed table (`dangersToConfirm` in
   * `dangerous-commands.ts`). Turning it off skips the question only for a single Terminal.
   */
  confirmDangerousCommands: boolean;
  /** Mark each Shell integration command at its prompt and on the scrollbar (`command-decorations.ts`). */
  commandDecorations: boolean;
  /** Pin the command line above its output while scrolling through it (`sticky-command.ts`). */
  stickyCommand: boolean;
  /** Command names (the program, without its directory) never pinned. */
  stickyCommandExclude: readonly string[];
  /** Mark the rows of the command under the pointer with a line at the left edge (`command-range.ts`). */
  commandRange: boolean;
  /** Offer a fix after a command fails in a common way (`command-fixes.ts`); it is only filled in. */
  commandFixes: boolean;
  /** Whether a Terminal's pane closes when it ends (`closesWhenEnded` in `features/workspace/tabs.ts`). */
  exitBehavior: TerminalExitBehavior;
  /** Find in a Terminal (`TerminalSearchBar`) tells upper from lower case. */
  searchCaseSensitive: boolean;
  /** Find matches only whole words. */
  searchWholeWord: boolean;
  /** Find reads the query as a regular expression (`terminal-search.ts`). */
  searchRegex: boolean;
  /** What Screen select labels (`screen-select.ts`): the built-in kinds chosen, in their fixed order. */
  screenSelectKinds: readonly ScreenSelectKind[];
  /** A regular expression Screen select labels too; "" for none. Never one that matches empty text. */
  screenSelectPattern: string;
  /** Show the columns and rows briefly when a shown Terminal changes size (`XtermView`). */
  sizeOverlay: boolean;
  /** Hide the mouse pointer over a Terminal once a key is typed, until the mouse moves (`xterm-pointer.ts`). */
  hidePointerWhileTyping: boolean;
  /**
   * Show characters typed at a remote shell prompt before the Host echoes them (`local-echo.ts`):
   * never, while echo latency is high, or always. Remote Terminals only.
   */
  localEcho: LocalEchoMode;
  /**
   * The time column left of every Terminal's rows (`xterm-time-column.ts`): off, the time of day each
   * row's output arrived, or how long after the command above it started.
   */
  timeColumn: TerminalTimeColumn;
}

export type TerminalTimeColumn = "off" | OutputTimeFormat;
export const terminalTimeColumns: readonly TerminalTimeColumn[] = ["off", "clock", "sinceCommand"];

export const minFontSize = 8;
export const maxFontSize = 32;
export const cursorStyles = ["block", "bar", "underline"] as const;
export const terminalBellModes = ["none", "flash", "sound"] as const;
/** Where a Terminal tab's title comes from: the program's title, the Host name, or `titleTemplate`. */
export type TerminalTitleSource = "shell" | "host" | "template";
export const terminalTitleSources: readonly TerminalTitleSource[] = ["shell", "host", "template"];
/**
 * When a Terminal's pane closes by itself: never, whenever it ends (its shell exited or its
 * Connection was lost), or only when its shell ended with an exit code on a live Connection.
 */
export type TerminalExitBehavior = "keep" | "always" | "userExit";
export const terminalExitBehaviors: readonly TerminalExitBehavior[] = ["keep", "always", "userExit"];
/** How a click opens a link in a Terminal: any click, or only one with Cmd (macOS) / Ctrl held. */
export type TerminalLinkOpen = "click" | "modifierClick";
export const terminalLinkOpenModes: readonly TerminalLinkOpen[] = ["click", "modifierClick"];
/** Open the Terminal menu, paste, copy the selection (paste when there is none), or do nothing. */
export type TerminalRightClick = "menu" | "paste" | "copyOrPaste" | "none";
export const terminalRightClickModes: readonly TerminalRightClick[] = ["menu", "paste", "copyOrPaste", "none"];
/** Ask each time, upload the dropped files, or type their local paths, quoted for the shell. */
/** `inTerminal`: an In-terminal transfer (`trz` typed at the prompt), used only when the Host has `trz`. */
export type TerminalRemoteFileDrop = "ask" | "upload" | "inTerminal" | "path";
export const terminalRemoteFileDropModes: readonly TerminalRemoteFileDrop[] = ["ask", "upload", "inTerminal", "path"];
/** Never, only while the Terminal has the focus, or always. */
export type TerminalClipboardWrites = "off" | "focused" | "always";
export const terminalClipboardWriteModes: readonly TerminalClipboardWrites[] = ["off", "focused", "always"];
export const defaultTitleTemplate = "{dir} — {command}";
const maxTitleTemplateLength = 200;

/** One line of at most 200 characters without control characters; blank gives the default. */
export function normalizeTitleTemplate(raw: unknown): string {
  if (typeof raw !== "string") return defaultTitleTemplate;
  const template = raw.replace(/\p{Cc}/gu, "").slice(0, maxTitleTemplateLength);
  return template.trim() ? template : defaultTitleTemplate;
}

/** The core's `DEFAULT_LOG_NAME_TEMPLATE`. */
export const defaultLogNameTemplate = "{host}-{date}-{time}";

/** One line of at most 200 characters without control characters; blank gives the default. */
export function normalizeLogNameTemplate(raw: unknown): string {
  if (typeof raw !== "string") return defaultLogNameTemplate;
  const template = raw.replace(/\p{Cc}/gu, "").slice(0, maxTitleTemplateLength);
  return template.trim() ? template : defaultLogNameTemplate;
}

/** Programs that draw their own screen or leave nothing worth pinning. */
export const defaultStickyCommandExclude: readonly string[] = [
  "clear", "reset", "exit", "history", "less", "more", "most", "man", "top", "htop", "btop", "watch",
  "vi", "vim", "nvim", "nano", "emacs", "tmux", "screen",
];

const maxStickyCommandExclude = 100;

/** Single words without control characters, each once; anything but a list gives the defaults. */
export function normalizeCommandNames(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return defaultStickyCommandExclude;
  const names = raw.filter((name): name is string => typeof name === "string")
    .map((name) => name.trim())
    .filter((name) => name.length > 0 && name.length <= 64 && !/[\s\p{Cc}]/u.test(name));
  return [...new Set(names)].slice(0, maxStickyCommandExclude);
}

export const terminalNumberFields = {
  fontSize: { min: minFontSize, max: maxFontSize, step: 1 },
  fontWeight: { min: 100, max: 900, step: 100 },
  lineHeight: { min: 1, max: 2.5, step: 0.01 },
  letterSpacing: { min: 0, max: 5, step: 1 },
  commandHistoryDays: { min: 1, max: 3650, step: 1 },
  logRetentionDays: { min: 0, max: 3650, step: 1 },
  logRetentionMiB: { min: 0, max: 1_048_576, step: 1 },
} as const;

export const defaultTerminalPrefs: TerminalPrefs = {
  fontFamily: 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, "Liberation Mono", monospace',
  fontSize: 13,
  fontWeight: 400,
  lineHeight: 1.2,
  letterSpacing: 0,
  cursorStyle: "block",
  cursorBlink: true,
  wordSeparator: ' ()[]{}\',"`',
  titleSource: "shell",
  titleTemplate: defaultTitleTemplate,
  bell: "none",
  ligatures: false,
  colorScheme: "app",
  importedSchemes: [],
  highlighting: defaultTerminalHighlighting,
  inlineImages: true,
  copyOnSelect: true,
  optionAsMeta: false,
  ctrlCCopies: false,
  rightClick: "menu",
  clipboardWrites: "focused",
  linkOpen: "click",
  pasteImages: false,
  remoteFileDrop: "ask",
  shellIntegration: true,
  commandHistory: false,
  commandHistoryDays: 365,
  inlineSuggestions: true,
  completionList: false,
  localShell: null,
  autoLog: false,
  showLatency: false,
  logDirectory: null,
  logNameTemplate: defaultLogNameTemplate,
  logTimestamps: false,
  logRetentionDays: 0,
  logRetentionMiB: 0,
  confirmMultilinePaste: true,
  confirmDangerousCommands: true,
  commandDecorations: true,
  stickyCommand: true,
  stickyCommandExclude: defaultStickyCommandExclude,
  commandRange: true,
  commandFixes: true,
  exitBehavior: "keep",
  searchCaseSensitive: false,
  searchWholeWord: false,
  searchRegex: false,
  screenSelectKinds: defaultScreenSelectKinds,
  screenSelectPattern: "",
  sizeOverlay: true,
  hidePointerWhileTyping: true,
  localEcho: "off",
  timeColumn: "off",
};

/** The `terminal` section of the settings file. */
export const terminalSetting = defineSection<TerminalPrefs>("terminal", defaultTerminalPrefs, (raw) =>
  normalizeTerminalPrefs(typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {}),
);

/**
 * Changes the shared font size by `steps` (pixels), including when several zoom events arrive before
 * React renders; whether it changed (not at a limit already).
 */
export function zoomTerminalFont(steps: number): boolean {
  const prefs = getSetting(terminalSetting);
  const fontSize = Math.min(maxFontSize, Math.max(minFontSize, prefs.fontSize + Math.trunc(steps)));
  if (fontSize === prefs.fontSize) return false;
  setSetting(terminalSetting, { ...prefs, fontSize });
  return true;
}

export function parseLocalShellId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && !/\p{Cc}/u.test(value) ? value : undefined;
}

/** Coerces untrusted input (a saved value, a settings field) into valid preferences. */
export function normalizeTerminalPrefs(raw: Partial<Record<keyof TerminalPrefs | "rightClickPaste", unknown>>): TerminalPrefs {
  const d = defaultTerminalPrefs;
  const importedSchemes = normalizeImportedTerminalSchemes(raw.importedSchemes);
  const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
  const fontFamily = typeof raw.fontFamily === "string" && raw.fontFamily.trim() ? raw.fontFamily.trim() : d.fontFamily;
  const bounded = (key: keyof typeof terminalNumberFields) => {
    const value = raw[key];
    const { min, max } = terminalNumberFields[key];
    return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : d[key];
  };
  return {
    fontFamily,
    fontSize: Math.round(bounded("fontSize")),
    fontWeight: Math.round(bounded("fontWeight") / 100) * 100,
    lineHeight: Math.round(bounded("lineHeight") * 100) / 100,
    letterSpacing: Math.round(bounded("letterSpacing")),
    cursorStyle: cursorStyles.find((style) => style === raw.cursorStyle) ?? d.cursorStyle,
    cursorBlink: bool(raw.cursorBlink, d.cursorBlink),
    wordSeparator: typeof raw.wordSeparator === "string" && raw.wordSeparator && !/\p{Cc}/u.test(raw.wordSeparator)
      ? raw.wordSeparator
      : d.wordSeparator,
    titleSource: terminalTitleSources.find((source) => source === raw.titleSource) ?? d.titleSource,
    titleTemplate: normalizeTitleTemplate(raw.titleTemplate),
    bell: terminalBellModes.find((mode) => mode === raw.bell) ?? d.bell,
    ligatures: bool(raw.ligatures, d.ligatures),
    colorScheme: isTerminalColorScheme(raw.colorScheme, importedSchemes) ? raw.colorScheme : d.colorScheme,
    importedSchemes,
    highlighting: normalizeTerminalHighlighting(raw.highlighting),
    inlineImages: bool(raw.inlineImages, d.inlineImages),
    copyOnSelect: bool(raw.copyOnSelect, d.copyOnSelect),
    optionAsMeta: bool(raw.optionAsMeta, d.optionAsMeta),
    ctrlCCopies: bool(raw.ctrlCCopies, d.ctrlCCopies),
    // Before the four actions, a switch: on pasted, off opened the menu.
    rightClick: terminalRightClickModes.find((mode) => mode === raw.rightClick) ??
      (raw.rightClickPaste === true ? "paste" : d.rightClick),
    clipboardWrites: terminalClipboardWriteModes.find((mode) => mode === raw.clipboardWrites) ?? d.clipboardWrites,
    linkOpen: terminalLinkOpenModes.find((mode) => mode === raw.linkOpen) ?? d.linkOpen,
    pasteImages: bool(raw.pasteImages, d.pasteImages),
    remoteFileDrop: terminalRemoteFileDropModes.find((mode) => mode === raw.remoteFileDrop) ?? d.remoteFileDrop,
    shellIntegration: bool(raw.shellIntegration, d.shellIntegration),
    commandHistory: bool(raw.commandHistory, d.commandHistory),
    commandHistoryDays: Math.round(bounded("commandHistoryDays")),
    inlineSuggestions: bool(raw.inlineSuggestions, d.inlineSuggestions),
    completionList: bool(raw.completionList, d.completionList),
    localShell: parseLocalShellId(raw.localShell) ?? d.localShell,
    autoLog: bool(raw.autoLog, d.autoLog),
    showLatency: bool(raw.showLatency, d.showLatency),
    logDirectory: typeof raw.logDirectory === "string" && raw.logDirectory.trim() ? raw.logDirectory : null,
    logNameTemplate: normalizeLogNameTemplate(raw.logNameTemplate),
    logTimestamps: bool(raw.logTimestamps, d.logTimestamps),
    logRetentionDays: Math.round(bounded("logRetentionDays")),
    logRetentionMiB: Math.round(bounded("logRetentionMiB")),
    confirmMultilinePaste: bool(raw.confirmMultilinePaste, d.confirmMultilinePaste),
    confirmDangerousCommands: bool(raw.confirmDangerousCommands, d.confirmDangerousCommands),
    commandDecorations: bool(raw.commandDecorations, d.commandDecorations),
    stickyCommand: bool(raw.stickyCommand, d.stickyCommand),
    stickyCommandExclude: normalizeCommandNames(raw.stickyCommandExclude),
    commandRange: bool(raw.commandRange, d.commandRange),
    commandFixes: bool(raw.commandFixes, d.commandFixes),
    exitBehavior: terminalExitBehaviors.find((behavior) => behavior === raw.exitBehavior) ?? d.exitBehavior,
    searchCaseSensitive: bool(raw.searchCaseSensitive, d.searchCaseSensitive),
    searchWholeWord: bool(raw.searchWholeWord, d.searchWholeWord),
    searchRegex: bool(raw.searchRegex, d.searchRegex),
    screenSelectKinds: Array.isArray(raw.screenSelectKinds)
      ? screenSelectKinds.filter((kind) => (raw.screenSelectKinds as unknown[]).includes(kind))
      : d.screenSelectKinds,
    screenSelectPattern: normalizeScreenSelectPattern(raw.screenSelectPattern),
    sizeOverlay: bool(raw.sizeOverlay, d.sizeOverlay),
    hidePointerWhileTyping: bool(raw.hidePointerWhileTyping, d.hidePointerWhileTyping),
    localEcho: localEchoModes.find((mode) => mode === raw.localEcho) ?? d.localEcho,
    timeColumn: terminalTimeColumns.find((mode) => mode === raw.timeColumn) ?? d.timeColumn,
  };
}
