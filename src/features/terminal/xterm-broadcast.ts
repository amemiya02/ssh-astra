import type { Terminal as XTerm } from "@xterm/xterm";
import type { Broadcast, CursorLine, WriterDetails } from "@/features/workspace/broadcast";
import { restoringScreen } from "@/features/workspace/tab-window-move";

/** Rows of a wrapped line read back from the cursor's: a prompt is short. */
const maxWrappedRows = 4;

/** The text before `xterm`'s cursor on the normal screen, joined with the rows it wrapped from. */
export function cursorLine(xterm: XTerm): CursorLine | undefined {
  const buffer = xterm.buffer.active;
  if (buffer.type !== "normal") return;
  const row = buffer.baseY + buffer.cursorY;
  let text = buffer.getLine(row)?.translateToString(false, 0, buffer.cursorX) ?? "";
  for (let above = row; above > row - maxWrappedRows && buffer.getLine(above)?.isWrapped; above--) {
    text = (buffer.getLine(above - 1)?.translateToString(false) ?? "") + text;
  }
  return { row, text };
}

/**
 * Registers a Terminal's live shell with Broadcast: each recipient's pastes are wrapped in its own
 * bracketed-paste mode, and every parsed output checks its screen for a password prompt (never a
 * restored screen's). Returns the unregister function.
 */
export function registerBroadcastWriter(
  broadcast: Broadcast,
  xterm: XTerm,
  { tabId, paneId, write, details, newShell }: {
    tabId: string;
    paneId: string;
    write(data: string): void | Promise<void>;
    details?: WriterDetails;
    /** The shell replaced one that went away (a reconnect, a restart). */
    newShell?: boolean;
  },
): () => void {
  const unregister = broadcast.register(
    tabId, paneId, write,
    () => xterm.modes.bracketedPasteMode && !xterm.options.ignoreBracketedPasteMode,
    () => xterm.buffer.active.type === "alternate",
    details,
    { cursorLine: () => cursorLine(xterm), newShell },
  );
  const parsed = xterm.onWriteParsed(() => {
    if (!restoringScreen(xterm)) broadcast.screenChanged(paneId);
  });
  return () => {
    parsed.dispose();
    unregister();
  };
}
