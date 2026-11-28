import type { Terminal } from "@xterm/xterm";
import { restoringScreen } from "@/features/workspace/tab-window-move";

/** Progress a program reported with `OSC 9;4`; `value` is a percentage. */
export type TerminalProgress =
  | { state: "normal"; value: number }
  | { state: "error" | "paused"; value?: number }
  | { state: "indeterminate" };

const progressSequence = /^4;([0-4])(?:;(\d*))?$/;

/**
 * Reads the payload of an `OSC 9` sequence: `4;<state>;<percent>`, where state
 * 0 removes the progress, 1 sets it, 2 is an error, 3 is indeterminate and 4 is
 * paused. `null` means removed; `undefined` means it is not a progress report.
 */
export function parseTerminalProgress(data: string): TerminalProgress | null | undefined {
  const match = progressSequence.exec(data);
  if (!match) return;
  const percent = match[2] ? Math.min(Number(match[2]), 100) : undefined;
  switch (match[1]) {
    case "0": return null;
    case "1": return { state: "normal", value: percent ?? 0 };
    case "3": return { state: "indeterminate" };
    default: {
      const state = match[1] === "2" ? "error" : "paused";
      return percent === undefined ? { state } : { state, value: percent };
    }
  }
}

/** Follows the progress sequences in a Terminal's output, except in a restored screen (`restoringScreen`); returns the stop call. */
export function watchTerminalProgress(terminal: Terminal, onProgress: (progress: TerminalProgress | null) => void): () => void {
  const handler = terminal.parser.registerOscHandler(9, (data) => {
    const progress = parseTerminalProgress(data);
    if (progress === undefined) return false;
    if (!restoringScreen(terminal)) onProgress(progress);
    return true;
  });
  return () => handler.dispose();
}
