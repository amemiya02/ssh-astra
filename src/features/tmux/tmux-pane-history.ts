import type { Terminal as XTerm } from "@xterm/xterm";
import { quietScreen } from "@/features/workspace/tab-window-move";

/**
 * Writes a tmux pane's history after what `xterm` was given before, as a restored screen
 * (`quietScreen`) from where it starts to where it ends: what tmux showed before the app attached
 * rings no bell, sends no notification and writes no clipboard here. `done` runs once it is written.
 */
export function writeQuietly(xterm: XTerm, data: Uint8Array, done: () => void) {
  let loud: (() => void) | undefined;
  xterm.write("", () => {
    loud = quietScreen(xterm);
  });
  xterm.write(data, () => {
    loud?.();
    done();
  });
}
