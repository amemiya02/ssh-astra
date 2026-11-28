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
  | "inputMethodText";

/** The parts of a `KeyboardEvent` the rules read. */
export type KeyRuleEvent = Pick<KeyboardEvent,
  "key" | "code" | "keyCode" | "isComposing" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey">;

interface KeyRule {
  /** Where the rule applies; `other` is Linux and the other Unix desktops. */
  platforms: readonly KeyRulePlatform[];
  matches(event: KeyRuleEvent): boolean;
  action: KeyRuleAction;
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
];

export function terminalKeyRule(event: KeyRuleEvent, platform: KeyRulePlatform): KeyRuleAction | undefined {
  return terminalKeyRules.find((rule) => rule.platforms.includes(platform) && rule.matches(event))?.action;
}
