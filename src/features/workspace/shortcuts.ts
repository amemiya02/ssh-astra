import type { BroadcastScope } from "./broadcast";
import type { PaneDirection } from "./pane-layout";
import type { SplitOrientation } from "./tabs";

/**
 * Keyboard shortcut tables by platform. Window-wide bindings on Windows and Linux
 * avoid plain Ctrl+letter, which the shell owns when a Terminal is focused.
 */
export type Platform = "mac" | "other";

export type WorkspaceCommand =
  | { type: "newTab" }
  | { type: "newWindow" }
  | { type: "closePane" }
  | { type: "reopenClosedTab" }
  | { type: "split"; orientation: SplitOrientation }
  | { type: "cycleTab"; step: 1 | -1 }
  | { type: "cyclePane"; step: 1 | -1 }
  | { type: "toggleMaximizePane" }
  /** Hide the Window's chrome but tabs and Terminals, or bring it back (Focus mode). */
  | { type: "toggleFocusMode" }
  | { type: "focusPaneInDirection"; direction: PaneDirection }
  /** 0-based, in layout order (`layoutPanes`). */
  | { type: "focusPaneNumber"; index: number }
  | { type: "swapPane"; direction: PaneDirection }
  | { type: "resizePane"; direction: PaneDirection }
  | { type: "moveTab"; step: 1 | -1 }
  /** Edit the active tab's title in place. */
  | { type: "renameTab" }
  /** 0-based; -1 is the last tab. */
  | { type: "goToTab"; index: number }
  | { type: "toggleBroadcast"; scope: BroadcastScope }
  | { type: "openPalette" }
  | { type: "openSettings" }
  | { type: "zoomTerminalFont"; step: 1 | -1 };

/** Where keyboard focus is: a Terminal owns every key but the reserved ones; the rest of the app owns a few more. */
export type KeyFocus = "terminal" | "app";

/** The parts of a `KeyboardEvent` a shortcut looks at. */
export interface KeyChord {
  key: string;
  /** The physical key (`KeyT`, `Digit1`, `BracketRight`): layout-independent. */
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export type Modifier = "meta" | "ctrl" | "alt" | "shift";
type FileHistoryShortcut = "fileBack" | "fileForward";
type FileClipboardShortcut = "fileCopy" | "fileCut" | "filePaste";
type FileTerminalShortcut = "fileInsertPath" | "fileTerminalCd";
type FilePanelShortcut = "filePreview";

export const paneSwapShortcuts = [
  { name: "swapPaneLeft", code: "ArrowLeft", direction: "left" },
  { name: "swapPaneRight", code: "ArrowRight", direction: "right" },
  { name: "swapPaneUp", code: "ArrowUp", direction: "up" },
  { name: "swapPaneDown", code: "ArrowDown", direction: "down" },
] as const;

export const paneFocusShortcuts = [
  { name: "focusPaneLeft", code: "ArrowLeft", direction: "left" },
  { name: "focusPaneRight", code: "ArrowRight", direction: "right" },
  { name: "focusPaneUp", code: "ArrowUp", direction: "up" },
  { name: "focusPaneDown", code: "ArrowDown", direction: "down" },
] as const;

export const paneResizeShortcuts = [
  { name: "resizePaneLeft", code: "ArrowLeft", direction: "left" },
  { name: "resizePaneRight", code: "ArrowRight", direction: "right" },
  { name: "resizePaneUp", code: "ArrowUp", direction: "up" },
  { name: "resizePaneDown", code: "ArrowDown", direction: "down" },
] as const;

/** Pane numbers (`pane-number-hold.ts`): holding these chords' modifiers shows each pane's number. */
const numberedPaneShortcuts = ["pane1", "pane2", "pane3", "pane4", "pane5", "pane6", "pane7", "pane8"] as const;

/** Command mark navigation a focused Terminal handles, by shortcut name. */
const commandMarkShortcuts = [
  "previousCommand", "nextCommand", "selectToPreviousCommand", "selectToNextCommand",
  "selectCommandOutput", "copyCommandOutput",
] as const;

/** Stable names are also the keys written to the shortcuts settings section. */
const numberedTabShortcuts = [
  "tab1", "tab2", "tab3", "tab4", "tab5", "tab6", "tab7", "tab8", "lastTab",
] as const;

export const shortcutNames = [
  "newTab", "newWindow", "closePane", "reopenClosedTab", "splitRight", "splitDown", "toggleMaximizePane", "toggleFocusMode",
  ...paneFocusShortcuts.map(({ name }) => name),
  ...paneSwapShortcuts.map(({ name }) => name),
  ...paneResizeShortcuts.map(({ name }) => name),
  ...numberedPaneShortcuts,
  "nextTab", "previousTab", "nextPane", "previousPane", "moveTabRight", "moveTabLeft", "renameTab",
  ...numberedTabShortcuts,
  "broadcastTab", "broadcastWindow", "commandPalette", "settings", "terminalZoomIn", "terminalZoomOut",
  "find", "commandHistory", "completionList", "pasteSelection", "screenSelect", "browseMode", ...commandMarkShortcuts, "fileBack", "fileForward", "fileCopy", "fileCut", "filePaste",
  "fileInsertPath", "fileTerminalCd", "filePreview",
] as const;

export type ShortcutName = (typeof shortcutNames)[number];

const modifiers = ["ctrl", "alt", "shift", "meta"] as const satisfies readonly Modifier[];

/** One key press of a shortcut, matched by physical key. */
interface Stroke {
  code: string;
  // Recorded character, for conflicts with defaults that match by symbol.
  key?: string;
  mods: readonly Modifier[];
}

type ShortcutChord = (Stroke | {
  code?: never;
  key: string;
  mods: readonly Modifier[];
}) & {
  /** A two-stroke shortcut: this key follows the chord (the leader) within `leaderTimeout`. */
  then?: Stroke;
};

export interface CapturedStroke {
  code: string;
  key: string;
  mods: readonly Modifier[];
}

export interface CapturedShortcut extends CapturedStroke {
  then?: CapturedStroke;
}

/** Missing entries use the default. Null marks an action displaced by another shortcut. */
export type ShortcutOverrides = Readonly<Partial<Record<ShortcutName, CapturedShortcut | null>>>;

type NamedBinding = ShortcutChord & { name: ShortcutName };

type Binding = NamedBinding & {
  command: WorkspaceCommand;
  /** Only when focus is outside a Terminal: the chord means something to the shell. */
  appOnly?: true;
  /**
   * Only once the focused element left the key unhandled (`matchUnclaimedShortcut`): F2 also
   * renames the selection in the File panel and the Host list.
   */
  unclaimed?: true;
  /**
   * As a two-stroke shortcut, its second key pressed again within `repeatTimeout` runs it again
   * without the leader (holding the key down repeats it too).
   */
  repeatable?: true;
};

const split = (orientation: SplitOrientation): WorkspaceCommand => ({ type: "split", orientation });

const goToTab = (mod: Modifier): Binding[] =>
  numberedTabShortcuts.map((name, index) => ({
    name,
    code: `Digit${index + 1}`,
    mods: [mod],
    command: { type: "goToTab", index: name === "lastTab" ? -1 : index },
  }));

const paneFocusBindings = (mods: Modifier[]): Binding[] =>
  paneFocusShortcuts.map(({ name, code, direction }) => ({ name, code, mods, command: { type: "focusPaneInDirection", direction } }));

// One per pane up to `maxPanesPerTab`, on the same modifiers as focus by direction.
const paneNumberBindings = (mods: Modifier[]): Binding[] =>
  numberedPaneShortcuts.map((name, index) => ({ name, code: `Digit${index + 1}`, mods, command: { type: "focusPaneNumber", index } }));

const paneSwapBindings = (mods: Modifier[]): Binding[] =>
  paneSwapShortcuts.map(({ name, code, direction }) => ({ name, code, mods, command: { type: "swapPane", direction } }));

// Held down, each repeat moves the divider again; the Terminals' sizes reach their shells coalesced.
const paneResizeBindings = (mods: Modifier[]): Binding[] =>
  paneResizeShortcuts.map(({ name, code, direction }) => ({ name, code, mods, command: { type: "resizePane", direction }, repeatable: true }));

// Two strokes: `leader`, then the arrow; each further arrow resizes again.
const paneResizeAfter = (leader: Stroke): Binding[] =>
  paneResizeShortcuts.map(({ name, code, direction }) => ({
    name, ...leader, then: { code, mods: [] }, command: { type: "resizePane", direction }, repeatable: true,
  }));

function zoomBindings(mod: Modifier): Binding[] {
  const increase: WorkspaceCommand = { type: "zoomTerminalFont", step: 1 };
  const decrease: WorkspaceCommand = { type: "zoomTerminalFont", step: -1 };
  // Match the symbol so the shortcut works on layouts with a dedicated plus key and on keypads.
  return [
    { name: "terminalZoomIn", key: "+", mods: [mod], command: increase },
    { name: "terminalZoomIn", key: "+", mods: [mod, "shift"], command: increase },
    { name: "terminalZoomIn", key: "=", mods: [mod], command: increase },
    { name: "terminalZoomOut", key: "-", mods: [mod], command: decrease },
    { name: "terminalZoomOut", key: "-", mods: [mod, "shift"], command: decrease },
  ];
}

const shared: Binding[] = [
  { name: "nextTab", code: "Tab", mods: ["ctrl"], command: { type: "cycleTab", step: 1 } },
  { name: "previousTab", code: "Tab", mods: ["ctrl", "shift"], command: { type: "cycleTab", step: -1 } },
  { name: "moveTabRight", code: "PageDown", mods: ["ctrl", "shift"], command: { type: "moveTab", step: 1 } },
  { name: "moveTabLeft", code: "PageUp", mods: ["ctrl", "shift"], command: { type: "moveTab", step: -1 } },
  // mc, htop and byobu use F2 in a Terminal.
  { name: "renameTab", code: "F2", mods: [], command: { type: "renameTab" }, appOnly: true, unclaimed: true },
];

const bindings: Record<Platform, Binding[]> = {
  mac: [
    { name: "newWindow", code: "KeyN", mods: ["meta"], command: { type: "newWindow" } },
    { name: "newTab", code: "KeyT", mods: ["meta"], command: { type: "newTab" } },
    { name: "closePane", code: "KeyW", mods: ["meta"], command: { type: "closePane" } },
    { name: "reopenClosedTab", code: "KeyT", mods: ["meta", "shift"], command: { type: "reopenClosedTab" } },
    { name: "splitRight", code: "KeyD", mods: ["meta"], command: split("horizontal") },
    { name: "splitDown", code: "KeyD", mods: ["meta", "shift"], command: split("vertical") },
    { name: "toggleMaximizePane", code: "Enter", mods: ["meta", "shift"], command: { type: "toggleMaximizePane" } },
    // Ctrl+Cmd+F is the system's Enter Full Screen.
    { name: "toggleFocusMode", code: "KeyF", mods: ["meta", "shift"], command: { type: "toggleFocusMode" } },
    // Cmd+arrows edit the line, Ctrl+arrows switch Spaces, Option+arrows move by word.
    ...paneFocusBindings(["ctrl", "meta"]),
    ...paneNumberBindings(["ctrl", "meta"]),
    ...paneSwapBindings(["meta", "alt"]),
    // Focus by direction plus Shift.
    ...paneResizeBindings(["ctrl", "meta", "shift"]),
    { name: "nextTab", code: "BracketRight", mods: ["meta", "shift"], command: { type: "cycleTab", step: 1 } },
    { name: "previousTab", code: "BracketLeft", mods: ["meta", "shift"], command: { type: "cycleTab", step: -1 } },
    { name: "nextPane", code: "BracketRight", mods: ["meta"], command: { type: "cyclePane", step: 1 } },
    { name: "previousPane", code: "BracketLeft", mods: ["meta"], command: { type: "cyclePane", step: -1 } },
    { name: "broadcastTab", code: "KeyB", mods: ["meta", "shift"], command: { type: "toggleBroadcast", scope: "tab" } },
    { name: "broadcastWindow", code: "KeyB", mods: ["meta", "shift", "alt"], command: { type: "toggleBroadcast", scope: "window" } },
    { name: "commandPalette", code: "KeyK", mods: ["meta"], command: { type: "openPalette" } },
    { name: "settings", code: "Comma", mods: ["meta"], command: { type: "openSettings" } },
    ...zoomBindings("meta"),
    ...goToTab("meta"),
    ...shared,
  ],
  other: [
    { name: "newWindow", code: "KeyN", mods: ["ctrl", "alt", "shift"], command: { type: "newWindow" } },
    { name: "newTab", code: "KeyT", mods: ["ctrl", "shift"], command: { type: "newTab" } },
    { name: "closePane", code: "KeyW", mods: ["ctrl", "shift"], command: { type: "closePane" } },
    // Ctrl+Shift+T is New Local terminal here.
    { name: "reopenClosedTab", code: "KeyT", mods: ["ctrl", "alt", "shift"], command: { type: "reopenClosedTab" } },
    { name: "splitRight", code: "KeyE", mods: ["ctrl", "shift"], command: split("horizontal") },
    { name: "splitDown", code: "KeyO", mods: ["ctrl", "shift"], command: split("vertical") },
    { name: "toggleMaximizePane", code: "Enter", mods: ["ctrl", "shift"], command: { type: "toggleMaximizePane" } },
    // Ctrl+Shift+F is Find in Terminal here.
    { name: "toggleFocusMode", code: "KeyF", mods: ["ctrl", "alt", "shift"], command: { type: "toggleFocusMode" } },
    // Ctrl+arrows move by word or between commands, and Ctrl+Alt+arrows switch desktop workspaces.
    ...paneFocusBindings(["alt", "shift"]),
    ...paneNumberBindings(["alt", "shift"]),
    ...paneSwapBindings(["ctrl", "alt", "shift"]),
    // No single chord is left: Ctrl+Shift+Up/Down select between commands, and the system takes
    // Win+arrows.
    ...paneResizeAfter({ code: "KeyS", mods: ["ctrl", "shift"] }),
    { name: "nextTab", code: "PageDown", mods: ["ctrl"], command: { type: "cycleTab", step: 1 } },
    { name: "previousTab", code: "PageUp", mods: ["ctrl"], command: { type: "cycleTab", step: -1 } },
    { name: "nextPane", code: "KeyN", mods: ["ctrl", "shift"], command: { type: "cyclePane", step: 1 } },
    { name: "previousPane", code: "KeyP", mods: ["ctrl", "shift"], command: { type: "cyclePane", step: -1 } },
    { name: "broadcastTab", code: "KeyB", mods: ["ctrl", "shift"], command: { type: "toggleBroadcast", scope: "tab" } },
    { name: "broadcastWindow", code: "KeyB", mods: ["ctrl", "shift", "alt"], command: { type: "toggleBroadcast", scope: "window" } },
    { name: "commandPalette", code: "KeyK", mods: ["ctrl", "shift"], command: { type: "openPalette" } },
    { name: "settings", code: "Comma", mods: ["ctrl", "shift"], command: { type: "openSettings" } },
    ...zoomBindings("ctrl"),
    // Ctrl+K is kill-line in readline and emacs, so a Terminal keeps it.
    { name: "commandPalette", code: "KeyK", mods: ["ctrl"], command: { type: "openPalette" }, appOnly: true },
    ...goToTab("alt"),
    ...shared,
  ],
};

/** Shortcuts a focused Terminal handles itself (xterm's key handler), not the window. */
export type TerminalCommand =
  | "find" | "commandHistory" | "completionList" | "pasteSelection" | "screenSelect" | "browseMode" | (typeof commandMarkShortcuts)[number];

interface TerminalBinding {
  name: ShortcutName;
  code: string;
  mods: Modifier[];
  command: TerminalCommand;
}

const completionList: TerminalBinding = { name: "completionList", code: "Space", mods: ["ctrl"], command: "completionList" };

/** Up/Down with `mod` jump between commands, adding Shift selects; `copy` copies the last output. */
function commandMarkBindings(mod: Modifier, copy: Modifier[]): TerminalBinding[] {
  const binding = (command: (typeof commandMarkShortcuts)[number], code: string, mods: Modifier[]): TerminalBinding =>
    ({ name: command, code, mods, command });
  return [
    binding("previousCommand", "ArrowUp", [mod]),
    binding("nextCommand", "ArrowDown", [mod]),
    binding("selectToPreviousCommand", "ArrowUp", [mod, "shift"]),
    binding("selectToNextCommand", "ArrowDown", [mod, "shift"]),
    binding("selectCommandOutput", "KeyA", [mod, "shift"]),
    binding("copyCommandOutput", "KeyC", copy),
  ];
}

const terminalBindings: Record<Platform, TerminalBinding[]> = {
  mac: [
    { name: "find", code: "KeyF", mods: ["meta"], command: "find" },
    { name: "commandHistory", code: "KeyH", mods: ["meta", "shift"], command: "commandHistory" },
    completionList,
    // Types the selection at the prompt without touching the clipboard.
    { name: "pasteSelection", code: "KeyV", mods: ["meta", "shift"], command: "pasteSelection" },
    // Labels the text worth copying on the screen (`xterm-screen-select.ts`).
    { name: "screenSelect", code: "Space", mods: ["meta", "shift"], command: "screenSelect" },
    // Holds the view still to read, select and copy by keyboard (`xterm-browse-mode.ts`).
    { name: "browseMode", code: "KeyM", mods: ["meta", "shift"], command: "browseMode" },
    ...commandMarkBindings("meta", ["meta", "shift"]),
  ],
  // Ctrl+F is forward-char in readline, so the shell keeps it.
  other: [
    { name: "find", code: "KeyF", mods: ["ctrl", "shift"], command: "find" },
    { name: "commandHistory", code: "KeyH", mods: ["ctrl", "shift"], command: "commandHistory" },
    completionList,
    // Ctrl+Shift+V is the web view's own clipboard paste.
    { name: "pasteSelection", code: "KeyV", mods: ["ctrl", "alt", "shift"], command: "pasteSelection" },
    { name: "screenSelect", code: "Space", mods: ["ctrl", "shift"], command: "screenSelect" },
    { name: "browseMode", code: "KeyM", mods: ["ctrl", "shift"], command: "browseMode" },
    // Ctrl+Shift+C is the usual Terminal copy elsewhere.
    ...commandMarkBindings("ctrl", ["ctrl", "alt", "shift"]),
  ],
};

const fileHistoryBindings: { code: string; mods: Modifier[]; name: FileHistoryShortcut }[] = [
  { name: "fileBack", code: "ArrowLeft", mods: ["alt"] },
  { name: "fileForward", code: "ArrowRight", mods: ["alt"] },
];

function fileClipboardBindings(platform: Platform): { code: string; mods: Modifier[]; name: FileClipboardShortcut }[] {
  const mod = platform === "mac" ? "meta" : "ctrl";
  return [
    { name: "fileCopy", code: "KeyC", mods: [mod] },
    { name: "fileCut", code: "KeyX", mods: [mod] },
    { name: "filePaste", code: "KeyV", mods: [mod] },
  ];
}

/** The File panel types into its own Terminal: the selection's paths, or `cd` to the folder shown. */
function fileTerminalBindings(platform: Platform): { code: string; mods: Modifier[]; name: FileTerminalShortcut }[] {
  const mod = platform === "mac" ? "meta" : "ctrl";
  return [
    { name: "fileInsertPath", code: "Enter", mods: [mod] },
    { name: "fileTerminalCd", code: "Enter", mods: [mod, "alt"] },
  ];
}

/** Shows or hides the File panel's preview: Quick Look's key on macOS, Explorer's preview pane key elsewhere. */
function filePanelBindings(platform: Platform): { code: string; mods: Modifier[]; name: FilePanelShortcut }[] {
  return [{ name: "filePreview", ...(platform === "mac" ? { code: "KeyY", mods: ["meta"] } : { code: "KeyP", mods: ["alt"] }) }];
}

type ResolvedBinding =
  | (Binding & { scope: "window" })
  | (NamedBinding & { scope: "terminal"; command: TerminalCommand })
  | (NamedBinding & { scope: "history"; name: FileHistoryShortcut })
  | (NamedBinding & { scope: "clipboard"; name: FileClipboardShortcut })
  | (NamedBinding & { scope: "fileTerminal"; name: FileTerminalShortcut })
  | (NamedBinding & { scope: "filePanel"; name: FilePanelShortcut });

export interface ResolvedShortcuts {
  platform: Platform;
  bindings: readonly ResolvedBinding[];
}

function defaultBindings(platform: Platform): ResolvedBinding[] {
  return [
    ...bindings[platform].map((b) => ({ ...b, scope: "window" as const })),
    ...terminalBindings[platform].map((b) => ({ ...b, scope: "terminal" as const })),
    ...fileHistoryBindings.map((b) => ({ ...b, scope: "history" as const })),
    ...fileClipboardBindings(platform).map((b) => ({ ...b, scope: "clipboard" as const })),
    ...fileTerminalBindings(platform).map((b) => ({ ...b, scope: "fileTerminal" as const })),
    ...filePanelBindings(platform).map((b) => ({ ...b, scope: "filePanel" as const })),
  ];
}

const defaults = { mac: defaultBindings("mac"), other: defaultBindings("other") };

function pressed(chord: KeyChord, mod: Modifier): boolean {
  return { meta: chord.metaKey, ctrl: chord.ctrlKey, alt: chord.altKey, shift: chord.shiftKey }[mod];
}

/** Exactly `mods` are held, no more. */
export function holdsExactly(chord: KeyChord, mods: readonly Modifier[]): boolean {
  return modifiers.every((mod) => pressed(chord, mod) === mods.includes(mod));
}

function matches(chord: KeyChord, binding: ShortcutChord): boolean {
  const sameKey = binding.code === undefined ? binding.key === chord.key : binding.code === chord.code;
  return sameKey && holdsExactly(chord, binding.mods);
}

function overlaps(left: Omit<ShortcutChord, "then">, right: Omit<ShortcutChord, "then">): boolean {
  const sameKey = left.code && right.code ? left.code === right.code : left.key === right.key;
  return sameKey && left.mods.length === right.mods.length && left.mods.every((mod) => right.mods.includes(mod));
}

/**
 * Two bindings can't both be kept: the same keys, or one's whole chord is the other's leader
 * (a prefix conflict). Two-stroke shortcuts may share a leader when their second keys differ.
 */
function collides(left: ShortcutChord, right: ShortcutChord): boolean {
  if (!overlaps(left, right)) return false;
  return !left.then || !right.then || overlaps(left.then, right.then);
}

export type ShortcutCaptureIssue = "shellCtrlLetter" | "missingModifier" | "unsupportedKey";

export function isModifierKey({ code, key }: Pick<KeyChord, "code" | "key">): boolean {
  return /^(Control|Shift|Alt|Meta)(Left|Right)$/.test(code) ||
    ["Control", "Shift", "Alt", "Meta", "AltGraph"].includes(key);
}

function shortcutIssue({ code, key, mods }: CapturedShortcut, platform: Platform): ShortcutCaptureIssue | undefined {
  if (isModifierKey({ code, key }) || !code || !key || ["Unidentified", "Dead", "Process"].includes(key) || code === "Unidentified") return "unsupportedKey";
  if (platform === "other" && mods.length === 1 && mods[0] === "ctrl" &&
    (/^Key[A-Z]$/.test(code) || /^\p{L}$/u.test(key))) return "shellCtrlLetter";
  if (!mods.some((mod) => mod !== "shift") && !/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return "missingModifier";
}

/** A two-stroke shortcut's second key needs no modifier; Esc is never one (it cancels the wait). */
function secondStrokeIssue({ code, key }: CapturedStroke): ShortcutCaptureIssue | undefined {
  if (isModifierKey({ code, key }) || !code || !key || ["Unidentified", "Dead", "Process"].includes(key) ||
    code === "Unidentified" || code === "Escape") return "unsupportedKey";
}

function captureIssue(chord: CapturedShortcut, platform: Platform): ShortcutCaptureIssue | undefined {
  return shortcutIssue(chord, platform) ?? (chord.then && secondStrokeIssue(chord.then));
}

export function captureShortcut(event: KeyChord, platform: Platform):
  { chord: CapturedShortcut } | { issue: ShortcutCaptureIssue } | null {
  if (isModifierKey(event)) return null;
  const chord = { code: event.code, key: event.key, mods: modifiers.filter((mod) => pressed(event, mod)) };
  const issue = shortcutIssue(chord, platform);
  return issue ? { issue } : { chord };
}

/** The second key of a two-stroke shortcut being recorded; `null` for a modifier on its own. */
export function captureSecondStroke(event: KeyChord):
  { stroke: CapturedStroke } | { issue: ShortcutCaptureIssue } | null {
  if (isModifierKey(event)) return null;
  const stroke = { code: event.code, key: event.key, mods: modifiers.filter((mod) => pressed(event, mod)) };
  const issue = secondStrokeIssue(stroke);
  return issue ? { issue } : { stroke };
}

/** Only window-wide shortcuts can take two strokes; a Terminal's or the File panel's own match one key. */
export function takesSecondStroke(name: ShortcutName, platform: Platform): boolean {
  return defaults[platform].some((binding) => binding.name === name && binding.scope === "window");
}

export type GlobalShortcutIssue = "globalMissingModifier" | "globalTypingKey" | "unsupportedKey";

/**
 * The global hotkey's keys (`globalHotkey` settings section, registered by the core): one
 * chord, never two strokes, since it fires in every app. It needs Ctrl, Alt or the system
 * key, and one of those alone on a letter or digit is refused: other apps type with it or
 * run their own commands on it.
 */
export function captureGlobalShortcut(event: KeyChord):
  { chord: CapturedStroke } | { issue: GlobalShortcutIssue } | null {
  if (isModifierKey(event)) return null;
  const mods = modifiers.filter((mod) => pressed(event, mod));
  const chord = { code: event.code, key: event.key, mods };
  if (!event.code || !event.key || ["Unidentified", "Dead", "Process"].includes(event.key) || event.code === "Unidentified") {
    return { issue: "unsupportedKey" };
  }
  if (!mods.some((mod) => mod !== "shift")) return { issue: "globalMissingModifier" };
  if (mods.length === 1 && /^(Key[A-Z]|Digit[0-9])$/.test(event.code)) return { issue: "globalTypingKey" };
  return { chord };
}

/** The saved global hotkey, or `null` for none or one this build can't read. */
export function parseGlobalShortcut(raw: unknown): CapturedStroke | null {
  return parseStroke(raw) ?? null;
}

/** In-app shortcuts on the same keys, which stop working while the global hotkey takes them. */
export function shortcutsUnderGlobal(chord: CapturedStroke, source: ResolvedShortcuts): ShortcutName[] {
  return [...new Set(source.bindings.filter((binding) => overlaps(binding, chord)).map((binding) => binding.name))];
}

function parseStroke(entry: unknown): CapturedStroke | undefined {
  if (!entry || typeof entry !== "object" || !("code" in entry) || !("key" in entry) || !("mods" in entry) ||
    typeof entry.code !== "string" || typeof entry.key !== "string" || !Array.isArray(entry.mods)) return undefined;
  const savedMods = entry.mods;
  const mods = modifiers.filter((mod) => savedMods.includes(mod));
  return mods.length === savedMods.length ? { code: entry.code, key: entry.key, mods } : undefined;
}

export function parseShortcutOverrides(raw: unknown): ShortcutOverrides {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const source = raw as Record<string, unknown>;
  const overrides: Partial<Record<ShortcutName, CapturedShortcut | null>> = {};
  for (const name of shortcutNames) {
    const entry = source[name];
    if (entry === null) {
      overrides[name] = null;
      continue;
    }
    const first = parseStroke(entry);
    if (!first) continue;
    const saved = (entry as { then?: unknown }).then;
    if (saved === undefined) {
      overrides[name] = first;
    } else {
      const then = parseStroke(saved);
      if (then) overrides[name] = { ...first, then };
    }
  }
  return overrides;
}

/** Applies persisted overrides to all scopes of the default table. */
export function resolveShortcuts(platform: Platform, overrides: ShortcutOverrides): ResolvedShortcuts {
  const custom: ResolvedBinding[] = [];
  const replaced = new Set<ShortcutName>();
  for (const name of shortcutNames) {
    const chord = overrides[name];
    if (chord === null) replaced.add(name);
    if (!chord || captureIssue(chord, platform) || custom.some((binding) => collides(chord, binding))) continue;
    const template = defaults[platform].find((binding) => binding.name === name);
    if (template && (!chord.then || template.scope === "window")) {
      custom.push(applyChord(template, chord));
      replaced.add(name);
    }
  }
  return {
    platform,
    bindings: [
      ...custom,
      ...defaults[platform].filter((binding) =>
        !replaced.has(binding.name) && !custom.some((override) => collides(override, binding))),
    ],
  };
}

/** A default binding of the action on the recorded keys; a leader is always claimed before the focused element. */
function applyChord(template: ResolvedBinding, { code, key, mods, then }: CapturedShortcut): ResolvedBinding {
  const binding: ResolvedBinding = { ...template, code, key, mods };
  delete binding.then;
  if (!then || binding.scope !== "window") return binding;
  delete binding.unclaimed;
  return { ...binding, then };
}

/** An undefined chord restores every default binding for the action. */
export function editShortcut(
  platform: Platform,
  overrides: ShortcutOverrides,
  name: ShortcutName,
  chord: CapturedShortcut | undefined,
  replace = false,
): { conflicts: ShortcutName[] } | { overrides: ShortcutOverrides } {
  const proposed = chord ? [chord] : defaults[platform].filter((binding) => binding.name === name);
  const conflicts = [...new Set(resolveShortcuts(platform, overrides).bindings
    .filter((binding) => binding.name !== name && proposed.some((key) => collides(key, binding)))
    .map((binding) => binding.name))];
  if (conflicts.length && !replace) return { conflicts };

  const next = { ...overrides };
  if (chord) next[name] = chord;
  else delete next[name];
  for (const conflict of conflicts) next[conflict] = null;
  return { overrides: next };
}

type ShortcutSource = Platform | ResolvedShortcuts;

function table(source: ShortcutSource): readonly ResolvedBinding[] {
  return typeof source === "string" ? defaults[source] : source.bindings;
}

/**
 * The workspace command a key press triggers, or `null` to let it reach the Terminal (or whatever has focus).
 * While a Terminal has focus only the reserved chords match; everything else goes to the remote program.
 */
export function matchShortcut(chord: KeyChord, source: ShortcutSource, focus: KeyFocus = "terminal"): WorkspaceCommand | null {
  return matchWindow(chord, source, focus, false);
}

/** The command of a binding marked `unclaimed`, for a key press the focused element did not handle. */
export function matchUnclaimedShortcut(chord: KeyChord, source: ShortcutSource, focus: KeyFocus): WorkspaceCommand | null {
  return matchWindow(chord, source, focus, true);
}

function matchWindow(chord: KeyChord, source: ShortcutSource, focus: KeyFocus, unclaimed: boolean) {
  const binding = windowBindings(source, focus).find((b) =>
    !b.then && (b.unclaimed ?? false) === unclaimed && matches(chord, b));
  return binding?.command ?? null;
}

function windowBindings(source: ShortcutSource, focus: KeyFocus): (Binding & { scope: "window" })[] {
  return table(source).filter((b): b is Binding & { scope: "window" } =>
    b.scope === "window" && (focus === "app" || !b.appOnly));
}

/** How long the window waits for a two-stroke shortcut's second key after its leader. */
export const leaderTimeout = 2000;
/** How long a repeatable two-stroke shortcut's second key keeps running it again without the leader. */
export const repeatTimeout = 1000;

/** A leader is recorded like any chord, by physical key. */
type Leader = Stroke;

/** Where the window is in a two-stroke shortcut between key presses (`null`: in none). */
export type KeySequence =
  /** The leader was pressed: the next key finishes the shortcut, or nothing. */
  | { stage: "leader"; leader: Leader }
  /** A repeatable shortcut ran: the second key of any repeatable one on this leader runs it again. */
  | { stage: "repeat"; leader: Leader }
  /** Another one ran: its second key, held down, repeats into nothing until released. */
  | { stage: "held"; code: string };

export interface KeyStep {
  /** The window takes the key: nothing else (the Terminal, the shell) sees it. */
  take: boolean;
  command?: WorkspaceCommand;
  sequence: KeySequence | null;
}

/**
 * The second key matches as recorded, or, while the leader's modifiers are still held, as if
 * pressed alone (Ctrl+Shift+S then Ctrl+Shift+← is Ctrl+Shift+S, ←).
 */
function matchesSecond(chord: KeyChord, then: Stroke, leader: Leader): boolean {
  return matches(chord, then) || (then.mods.length === 0 && chord.code === then.code && holdsExactly(chord, leader.mods));
}

function secondStroke(chord: KeyChord, leader: Leader, source: ShortcutSource, focus: KeyFocus) {
  return windowBindings(source, focus).find((b) => b.then && overlaps(b, leader) && matchesSecond(chord, b.then, leader));
}

/**
 * One window keydown through the shortcut table, single chords and two-stroke ones alike. The
 * leader is taken and starts a wait (`leaderTimeout`); whatever key follows is taken too: the
 * second key runs its shortcut, Esc and any other key just end the wait, so none reaches the
 * shell. Modifiers on their own and the leader's own auto-repeat keep waiting.
 */
export function stepShortcut(
  sequence: KeySequence | null,
  chord: KeyChord & { repeat?: boolean },
  source: ShortcutSource,
  focus: KeyFocus,
): KeyStep {
  if (sequence?.stage === "leader") {
    if (isModifierKey(chord) || (chord.repeat && matches(chord, sequence.leader))) return { take: true, sequence };
    const { leader } = sequence;
    const binding = chord.code === "Escape" ? undefined : secondStroke(chord, leader, source, focus);
    if (!binding) return { take: true, sequence: null };
    const next: KeySequence = binding.repeatable ? { stage: "repeat", leader } : { stage: "held", code: chord.code };
    return { take: true, command: binding.command, sequence: next };
  }
  if (sequence?.stage === "repeat") {
    if (isModifierKey(chord)) return { take: true, sequence };
    if (chord.code === "Escape") return { take: true, sequence: null };
    const binding = secondStroke(chord, sequence.leader, source, focus);
    if (binding?.repeatable) return { take: true, command: binding.command, sequence };
  }
  if (sequence?.stage === "held" && chord.repeat && chord.code === sequence.code) return { take: true, sequence };

  const command = matchShortcut(chord, source, focus);
  if (command) return { take: true, command, sequence: null };
  const leader = windowBindings(source, focus).find((b) => b.then && matches(chord, b));
  if (leader?.code !== undefined) return { take: true, sequence: { stage: "leader", leader: { code: leader.code, key: leader.key, mods: leader.mods } } };
  return { take: false, sequence: null };
}

/** A keyup: letting go of a finished shortcut's second key stops swallowing its auto-repeat. */
export function releaseShortcutKey(sequence: KeySequence | null, code: string): KeySequence | null {
  return sequence?.stage === "held" && sequence.code === code ? null : sequence;
}

/** How long the window keeps `sequence` before dropping it, if it waits for anything. */
export function sequenceTimeout(sequence: KeySequence | null): number | undefined {
  if (sequence?.stage === "leader") return leaderTimeout;
  if (sequence?.stage === "repeat") return repeatTimeout;
}

/** The leader to show while the window waits for a second key, written like `shortcutLabel`. */
export function sequenceLabel(sequence: KeySequence | null, source: ShortcutSource): string | undefined {
  if (sequence?.stage !== "leader" && sequence?.stage !== "repeat") return undefined;
  return strokeLabel(sequence.leader, typeof source === "string" ? source : source.platform);
}

/** The modifiers that show pane numbers while held: pane 1's shortcut's, or none while it is unassigned. */
export function paneNumberModifiers(source: ResolvedShortcuts): Modifier[] | undefined {
  const binding = source.bindings.find((b) => b.name === "pane1");
  if (binding?.then) return undefined;
  return binding && modifiers.filter((mod) => binding.mods.includes(mod));
}

/** The Terminal's own command a key press inside it triggers (e.g. find), or `null`. */
export function matchTerminalShortcut(chord: KeyChord, source: ShortcutSource): TerminalCommand | null {
  const binding = table(source).find((b) => b.scope === "terminal" && matches(chord, b));
  return binding?.scope === "terminal" ? binding.command : null;
}

/** History shortcuts are handled by the focused File panel. */
export function matchFileHistoryShortcut(chord: KeyChord, source: ShortcutSource = "other") {
  const binding = table(source).find((b) => b.scope === "history" && matches(chord, b));
  return binding?.scope === "history" ? binding.name : null;
}

/** File clipboard shortcuts are scoped to the File panel. */
export function matchFileClipboardShortcut(chord: KeyChord, source: ShortcutSource) {
  const binding = table(source).find((b) => b.scope === "clipboard" && matches(chord, b));
  return binding?.scope === "clipboard" ? binding.name : null;
}

/** The File panel's shortcuts that type into its Terminal. */
export function matchFileTerminalShortcut(chord: KeyChord, source: ShortcutSource) {
  const binding = table(source).find((b) => b.scope === "fileTerminal" && matches(chord, b));
  return binding?.scope === "fileTerminal" ? binding.name : null;
}

/** The File panel's own shortcuts (the preview). */
export function matchFilePreviewShortcut(chord: KeyChord, source: ShortcutSource) {
  const binding = table(source).find((b) => b.scope === "filePanel" && matches(chord, b));
  return binding?.scope === "filePanel" ? binding.name : null;
}

const macSymbols: Record<Modifier, string> = { ctrl: "⌃", alt: "⌥", shift: "⇧", meta: "⌘" };
const pcNames: Record<Modifier, string> = { ctrl: "Ctrl", alt: "Alt", shift: "Shift", meta: "Win" };

function physicalKeyName(code: string): string {
  if (code.startsWith("Key")) return code.slice(3);
  if (code.startsWith("Digit")) return code.slice(5);
  return {
    BracketRight: "]", BracketLeft: "[", Comma: ",", Equal: "=", Minus: "-", Period: ".",
    Slash: "/", Backslash: "\\", Semicolon: ";", Quote: "'", Backquote: "`",
  }[code] ?? code;
}

function keyName(code: string): string {
  return {
    ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓",
    PageDown: "PgDn", PageUp: "PgUp", Escape: "Esc",
  }[code] ?? physicalKeyName(code);
}

/** A two-stroke shortcut is its leader, a space, then the second key: `⌘K T`, `Ctrl+Shift+S ←`. */
function chordLabel(binding: ShortcutChord, platform: Platform): string {
  const first = strokeLabel(binding, platform);
  return binding.then ? `${first} ${strokeLabel(binding.then, platform)}` : first;
}

function strokeLabel(binding: { code?: string; key?: string; mods: readonly Modifier[] }, platform: Platform): string {
  const key = binding.code === undefined ? binding.key ?? "" : keyName(binding.code);
  if (platform === "mac") {
    // macOS orders modifiers ⌃⌥⇧⌘.
    return modifiers.filter((mod) => binding.mods.includes(mod)).map((mod) => macSymbols[mod]).join("") + key;
  }
  return [...modifiers.filter((mod) => binding.mods.includes(mod)).map((mod) => pcNames[mod]), key].join("+");
}

/** How recorded keys are written, before they are saved. */
export function capturedShortcutLabel(chord: CapturedShortcut, platform: Platform): string {
  return chordLabel(chord, platform);
}

/** How a named shortcut is written for tooltips and palette actions. */
export function shortcutLabel(name: ShortcutName, source: ShortcutSource): string {
  const binding = table(source).find((b) => b.name === name);
  if (!binding) return "";
  return chordLabel(binding, typeof source === "string" ? source : source.platform);
}

/** Physical keys written in the notation used by aria-keyshortcuts. */
export function shortcutAriaLabel(name: ShortcutName, source: ResolvedShortcuts): string | undefined {
  const binding = source.bindings.find((b) => b.name === name);
  // aria-keyshortcuts has no way to write a key sequence.
  if (!binding || binding.then) return undefined;
  const names: Record<Modifier, string> = { ctrl: "Control", alt: "Alt", shift: "Shift", meta: "Meta" };
  const key = binding.code === undefined ? binding.key : physicalKeyName(binding.code);
  const keyToken = key === "+" ? "Plus" : key === " " ? "Space" : key;
  return [...modifiers.filter((mod) => binding.mods.includes(mod)).map((mod) => names[mod]), keyToken].join("+");
}

/** All current combinations, including alternate defaults, for the shortcut editor. */
export function shortcutLabels(name: ShortcutName, source: ResolvedShortcuts): string[] {
  return source.bindings.filter((b) => b.name === name).map((b) => chordLabel(b, source.platform));
}

export function operatingSystem(): "mac" | "windows" | "other" {
  const agent = typeof navigator !== "undefined" ? navigator.userAgent : "";
  if (/Mac|iPhone|iPad/.test(agent)) return "mac";
  return /Windows/.test(agent) ? "windows" : "other";
}

export function currentPlatform(): Platform {
  return operatingSystem() === "mac" ? "mac" : "other";
}
