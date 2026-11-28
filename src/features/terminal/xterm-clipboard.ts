import type { Terminal } from "@xterm/xterm";
import { restoringScreen } from "@/features/workspace/tab-window-move";
import type { TerminalClipboardWrites } from "./terminal-prefs";

/** The most text, in UTF-8 bytes, one OSC 52 write may put on the clipboard; a larger write is dropped. */
export const maxClipboardWriteBytes = 1024 * 1024;
const maxPayloadLength = Math.ceil(maxClipboardWriteBytes / 3) * 4;

/**
 * The text an OSC 52 payload (`<selection>;<base64>`) writes, or null for anything else: a read
 * request (`?`), an empty write (which would clear the clipboard), more than `maxClipboardWriteBytes`,
 * or bytes that are not base64-encoded UTF-8. The selection (`c`, `p`, `s`, `0`-`7` or none) is ignored:
 * every write goes to the system clipboard.
 */
export function clipboardWriteText(payload: string): string | null {
  const separator = payload.indexOf(";");
  if (separator < 0 || !/^[cpqs0-7]*$/.test(payload.slice(0, separator))) return null;
  const data = payload.slice(separator + 1);
  if (!data || data === "?" || data.length > maxPayloadLength) return null;
  let binary: string;
  try {
    binary = atob(data);
  } catch {
    return null;
  }
  if (binary.length > maxClipboardWriteBytes) return null;
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes) || null;
  } catch {
    return null;
  }
}

/**
 * Lets programs in the Terminal (vim, tmux) copy to the local clipboard with OSC 52, as `mode()` allows:
 * never, only while this Terminal has the focus in the focused window, or always. Writes only: a request
 * to read the clipboard is swallowed without a reply. Nothing written while a screen is restored copies.
 */
export function attachClipboardWrites(xterm: Terminal, options: {
  mode(): TerminalClipboardWrites;
  write(text: string): void;
}): { dispose(): void } {
  const focused = () => {
    const textarea = xterm.textarea;
    return textarea !== undefined && textarea.ownerDocument.hasFocus() && textarea.ownerDocument.activeElement === textarea;
  };
  return xterm.parser.registerOscHandler(52, (payload) => {
    const mode = options.mode();
    if (mode === "off" || restoringScreen(xterm) || (mode === "focused" && !focused())) return true;
    const text = clipboardWriteText(payload);
    if (text !== null) options.write(text);
    return true;
  });
}
