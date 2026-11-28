import type { Terminal } from "@xterm/xterm";
import {
  keyRuleSequence, terminalKeyRule, type KeyRuleAction, type KeyRuleContext, type KeyRulePlatform,
} from "./terminal-key-rules";

/**
 * Carries out `terminalKeyRules` on one xterm. `keydown` is called from the
 * Terminal's custom key handler, which xterm runs first in its own keydown.
 *
 * It depends on xterm's internal `_keyDownSeen`, which makes xterm ignore text
 * the web view inserts while a key it saw is still down (the version is pinned
 * in package.json).
 */
export interface XtermKeyRules {
  /** The rule for a keydown, applied; `undefined` when no rule matches. */
  keydown(event: KeyboardEvent): KeyRuleAction | undefined;
  /**
   * Types what a line editing or Meta action sends, as the user's input. False for other actions.
   * The caller does this only once no shortcut took the key.
   */
  type(event: KeyboardEvent, action: KeyRuleAction): boolean;
  dispose(): void;
}

interface Core {
  _keyDownSeen: boolean;
}

export function attachKeyRules(
  xterm: Terminal, platform: KeyRulePlatform, options: { optionAsMeta(): boolean; ctrlCCopies(): boolean },
): XtermKeyRules {
  const core = (xterm as unknown as { _core: Core })._core;
  const element = xterm.element;
  const textarea = xterm.textarea;
  /** xterm's flag before the keydown being handled set it. */
  let seenBefore = false;
  /** An `inputMethodText` key is down and xterm has not typed anything for it yet. */
  let awaitingText = false;
  let sentDuringInput = false;

  // Capture on an ancestor runs before xterm's listeners on the textarea.
  const beforeKeyDown = () => { seenBefore = core._keyDownSeen; };
  const beforeInput = () => { sentDuringInput = false; };
  const stopAwaiting = () => { awaitingText = false; };
  const onData = xterm.onData(() => { sentDuringInput = true; });
  // Registered after xterm's own listener, so it sees whether xterm typed the text.
  const afterInput = (event: Event) => {
    if (!awaitingText) return;
    awaitingText = false;
    const { data, inputType } = event as InputEvent;
    if (!sentDuringInput && inputType === "insertText" && data) xterm.input(data);
  };

  element?.addEventListener("keydown", beforeKeyDown, true);
  element?.addEventListener("input", beforeInput, true);
  // xterm types a keypress's character itself.
  element?.addEventListener("keypress", stopAwaiting, true);
  textarea?.addEventListener("keyup", stopAwaiting, true);
  textarea?.addEventListener("compositionstart", stopAwaiting);
  textarea?.addEventListener("input", afterInput, true);

  const context = (): KeyRuleContext => ({
    optionAsMeta: options.optionAsMeta(),
    alternateScreen: xterm.buffer.active.type === "alternate",
    applicationCursorKeys: xterm.modes.applicationCursorKeysMode,
    ctrlCCopies: options.ctrlCCopies(),
    hasSelection: xterm.hasSelection(),
  });

  return {
    keydown(event) {
      const action = terminalKeyRule(event, platform, context());
      if (action === "inputModeSwitch") core._keyDownSeen = seenBefore;
      awaitingText = action === "inputMethodText";
      return action;
    },
    type(event, action) {
      const sequence = keyRuleSequence(action, event, context());
      if (sequence === undefined) return false;
      xterm.input(sequence, true);
      return true;
    },
    dispose() {
      onData.dispose();
      element?.removeEventListener("keydown", beforeKeyDown, true);
      element?.removeEventListener("input", beforeInput, true);
      element?.removeEventListener("keypress", stopAwaiting, true);
      textarea?.removeEventListener("keyup", stopAwaiting, true);
      textarea?.removeEventListener("compositionstart", stopAwaiting);
      textarea?.removeEventListener("input", afterInput, true);
    },
  };
}
