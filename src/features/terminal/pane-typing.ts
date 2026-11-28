/**
 * Typing into a remote Terminal from elsewhere in the app (the File panel's paths and `cd`): only
 * into that Terminal, never through Broadcast.
 */

/** What a Terminal is doing when the app wants to type into it. */
export interface PaneTypingState {
  /** Its shell is running and connected, and the pane is not moving to another Window. */
  live: boolean;
  browse: boolean;
  /** tmux control mode runs in it, so typing does not reach the shell. */
  tmuxView: boolean;
  alternateScreen: boolean;
  /** Shell integration reports the shell waiting at an empty prompt. */
  atEmptyPrompt: boolean;
}

/**
 * - `insert`: text at the cursor as one paste, never with Enter (`planPaste` rules), so it also
 *   reaches a full-screen program or a half-typed command line.
 * - `command`: a command line run with Enter at an empty prompt (the Run again rule); with a
 *   command line half typed or a command running it is only pasted, and a full-screen program
 *   gets nothing.
 */
export type PaneTypingKind = "insert" | "command";

/** `browse`: refused because browse mode is on, which says so itself (`refuseBrowseInput`). */
export function planPaneTyping(kind: PaneTypingKind, state: PaneTypingState): "run" | "paste" | "refuse" | "browse" {
  if (!state.live || state.tmuxView) return "refuse";
  if (state.browse) return "browse";
  if (kind === "insert") return "paste";
  if (state.alternateScreen) return "refuse";
  return state.atEmptyPrompt ? "run" : "paste";
}

/** How it went: run with Enter, typed without Enter, or nothing typed. */
export type PaneTyped = "ran" | "typed" | "refused" | "browse";

export interface PaneTyping {
  insert(text: string): PaneTyped;
  command(commandLine: string): PaneTyped;
}

export function createPaneTypings() {
  const typings = new Map<string, PaneTyping>();
  return {
    /** Offers a mounted Terminal's typing; returns the unregister call. */
    register(paneId: string, typing: PaneTyping): () => void {
      typings.set(paneId, typing);
      return () => {
        if (typings.get(paneId) === typing) typings.delete(paneId);
      };
    },
    get: (paneId: string): PaneTyping | undefined => typings.get(paneId),
  };
}

export type PaneTypings = ReturnType<typeof createPaneTypings>;

/** Every mounted remote Terminal's typing, by pane id. */
export const paneTypings = createPaneTypings();
