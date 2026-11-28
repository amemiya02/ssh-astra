import type { operatingSystem } from "@/features/workspace/shortcuts";

/**
 * The Terminal's key fixes: one table of rules, each for the platforms whose
 * web view needs it. `XtermView` asks `terminalKeyRule` about every keydown
 * before xterm or any app feature (shortcuts, the completion list, history
 * suggestions) sees it; `xterm-key-rules.ts` carries the actions out.
 */
export type KeyRulePlatform = ReturnType<typeof operatingSystem>;

export type KeyRuleAction =
  /**
   * The input method is processing the key (composing, choosing a candidate,
   * confirming). xterm's composition handling takes it and the app's own key
   * handling ignores it: it is not an Enter, an arrow or a shortcut.
   */
  | "inputMethod"
  /**
   * A bare Shift, which some input methods use to switch to English and
   * commit what is being composed. Shift sends nothing, so it must not stop
   * xterm from taking that committed text.
   */
  | "inputModeSwitch"
  /**
   * A key an input method may turn into other text without composing (a
   * comma into "，"). xterm must not send the key's own character and cancel
   * the key; the text arrives in the key's keypress or input event instead.
   */
  | "inputMethodText"
  /** Line editing: the bytes shells and readline take for it (`keyRuleSequence`). */
  | "wordLeft"
  | "wordRight"
  | "deleteWordLeft"
  | "lineStart"
  | "lineEnd"
  /** Option as Meta: Esc, then the key without Option. */
  | "meta"
  /** Windows and Linux, `ctrlCCopies` on: Ctrl+C copies the selection (and clears it) instead of interrupting. */
  | "copySelection";

/** What the rules know about the Terminal besides the key. */
export interface KeyRuleContext {
  /** The `optionAsMeta` Terminal setting (macOS). */
  optionAsMeta: boolean;
  /** A full-screen program has the alternate screen, so no shell is editing a line. */
  alternateScreen: boolean;
  /** The program asked for application cursor keys (DECCKM). */
  applicationCursorKeys: boolean;
  /** The `ctrlCCopies` Terminal setting (Windows and Linux). */
  ctrlCCopies: boolean;
  /** Text is selected in the Terminal. */
  hasSelection: boolean;
}

const plainShell: KeyRuleContext = {
  optionAsMeta: false, alternateScreen: false, applicationCursorKeys: false, ctrlCCopies: false, hasSelection: false,
};

/** The parts of a `KeyboardEvent` the rules read. */
export type KeyRuleEvent = Pick<KeyboardEvent,
  "key" | "code" | "keyCode" | "isComposing" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey">;

interface KeyRule {
  /** Where the rule applies; `other` is Linux and the other Unix desktops. */
  platforms: readonly KeyRulePlatform[];
  matches(event: KeyRuleEvent, context: KeyRuleContext): boolean;
  action: KeyRuleAction;
}

type Modifier = "shiftKey" | "ctrlKey" | "altKey" | "metaKey";

/** `code` with exactly `mods` held. */
function chord(code: string, ...mods: Modifier[]) {
  const all: Modifier[] = ["shiftKey", "ctrlKey", "altKey", "metaKey"];
  return (event: KeyRuleEvent) => event.code === code && all.every((mod) => event[mod] === mods.includes(mod));
}

/** Keys Option as Meta turns into Esc + the key: letters, digits, punctuation and Space. */
function typesCharacter(code: string): boolean {
  return /^(Key[A-Z]|Digit\d)$/.test(code) || punctuationKeys.has(code) || code === "Space";
}

const everywhere: readonly KeyRulePlatform[] = ["mac", "windows", "other"];

/** Keys that type punctuation, which Fcitx5 and others turn into Chinese punctuation. */
const punctuationKeys = new Set([
  "Backquote", "Minus", "Equal", "BracketLeft", "BracketRight", "Backslash",
  "Semicolon", "Quote", "Comma", "Period", "Slash", "IntlBackslash",
]);

/** Checked in order; the first match wins. */
export const terminalKeyRules: readonly KeyRule[] = [
  {
    // Before the input method rule: WebKit marks Option's dead keys (Option+E) 229 too.
    platforms: ["mac"],
    matches: (event, { optionAsMeta }) => optionAsMeta && event.altKey && !event.metaKey && !event.ctrlKey &&
      !event.isComposing && typesCharacter(event.code),
    action: "meta",
  },
  {
    // Chromium marks every key an input method takes with keyCode 229 ("Process").
    // WebKit ends a composition before the key that confirms it, so that key has
    // `isComposing` false but keyCode 229.
    platforms: everywhere,
    matches: (event) => event.isComposing || event.keyCode === 229 || event.key === "Process",
    action: "inputMethod",
  },
  {
    // Sogou commits the composition when Shift switches it to English, while
    // Shift is still down; xterm drops input that arrives during a keydown.
    platforms: ["windows"],
    matches: (event) => event.key === "Shift",
    action: "inputModeSwitch",
  },
  {
    // Fcitx5 converts punctuation in the web view's default handling of the key,
    // which xterm prevents when it handles the key on keydown.
    platforms: ["other"],
    matches: (event) => !event.ctrlKey && !event.altKey && !event.metaKey && (
      punctuationKeys.has(event.code) ||
      (event.shiftKey && (/^Digit\d$/.test(event.code) || event.code === "Space"))
    ),
    action: "inputMethodText",
  },
  {
    // Only with a selection, so Ctrl+C still interrupts whenever nothing is selected.
    platforms: ["windows", "other"],
    matches: (event, { ctrlCCopies, hasSelection }) => ctrlCCopies && hasSelection && chord("KeyC", "ctrlKey")(event),
    action: "copySelection",
  },
  // macOS text editing keys. xterm sends Esc [1;3D for Option+Left, which shells don't bind, and nothing for Cmd+Left.
  { platforms: ["mac"], matches: chord("ArrowLeft", "altKey"), action: "wordLeft" },
  { platforms: ["mac"], matches: chord("ArrowRight", "altKey"), action: "wordRight" },
  { platforms: ["mac"], matches: chord("Backspace", "altKey"), action: "deleteWordLeft" },
  { platforms: ["mac"], matches: chord("ArrowLeft", "metaKey"), action: "lineStart" },
  { platforms: ["mac"], matches: chord("ArrowRight", "metaKey"), action: "lineEnd" },
  // The same with Ctrl elsewhere, at a shell only: full-screen programs know xterm's own Ctrl+arrow sequences,
  // and Ctrl+Backspace would otherwise send ^H, which deletes one character.
  ...([["ArrowLeft", "wordLeft"], ["ArrowRight", "wordRight"], ["Backspace", "deleteWordLeft"]] as const).map(([code, action]) => ({
    platforms: ["windows", "other"] as const,
    matches: (event: KeyRuleEvent, context: KeyRuleContext) => !context.alternateScreen && chord(code, "ctrlKey")(event),
    action,
  })),
];

export function terminalKeyRule(
  event: KeyRuleEvent, platform: KeyRulePlatform, context: KeyRuleContext = plainShell,
): KeyRuleAction | undefined {
  return terminalKeyRules.find((rule) => rule.platforms.includes(platform) && rule.matches(event, context))?.action;
}

/** The unshifted and shifted character of a digit or punctuation key on a US layout. */
const usCharacters: Record<string, readonly [string, string]> = {
  Digit0: ["0", ")"], Digit1: ["1", "!"], Digit2: ["2", "@"], Digit3: ["3", "#"], Digit4: ["4", "$"],
  Digit5: ["5", "%"], Digit6: ["6", "^"], Digit7: ["7", "&"], Digit8: ["8", "*"], Digit9: ["9", "("],
  Backquote: ["`", "~"], Minus: ["-", "_"], Equal: ["=", "+"], BracketLeft: ["[", "{"], BracketRight: ["]", "}"],
  Backslash: ["\\", "|"], IntlBackslash: ["`", "~"], Semicolon: [";", ":"], Quote: ["'", "\""],
  Comma: [",", "<"], Period: [".", ">"], Slash: ["/", "?"], Space: [" ", " "],
};

/** The key Option as Meta sends after Esc: the layout's letter (WebKit's keyCode ignores Option), else the US one. */
function metaCharacter(event: KeyRuleEvent): string | undefined {
  const letter = event.keyCode >= 65 && event.keyCode <= 90
    ? String.fromCharCode(event.keyCode)
    : /^Key[A-Z]$/.test(event.code) ? event.code.slice(3) : undefined;
  if (letter) return event.shiftKey ? letter : letter.toLowerCase();
  return usCharacters[event.code]?.[event.shiftKey ? 1 : 0];
}

/** The bytes a line editing or Meta action types; `undefined` for the input method actions, which type nothing. */
export function keyRuleSequence(action: KeyRuleAction, event: KeyRuleEvent, context: KeyRuleContext): string | undefined {
  // Home and End for a full-screen program; at a shell Ctrl+A / Ctrl+E, which every line editor binds.
  const homeEnd = (final: "H" | "F") => (context.applicationCursorKeys ? "\x1bO" : "\x1b[") + final;
  switch (action) {
    case "wordLeft": return "\x1bb";
    case "wordRight": return "\x1bf";
    case "deleteWordLeft": return "\x1b\x7f";
    case "lineStart": return context.alternateScreen ? homeEnd("H") : "\x01";
    case "lineEnd": return context.alternateScreen ? homeEnd("F") : "\x05";
    case "meta": {
      const character = metaCharacter(event);
      return character === undefined ? undefined : `\x1b${character}`;
    }
    default: return undefined;
  }
}
