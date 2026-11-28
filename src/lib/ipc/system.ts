import { invoke } from "@tauri-apps/api/core";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { open, save } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";

/**
 * The system clipboard, through the Tauri plugin rather than
 * `navigator.clipboard` (WebKit asks the user before every read).
 */
export function readClipboardText(): Promise<string> {
  return readText();
}

export function writeClipboardText(text: string): Promise<void> {
  return writeText(text);
}

/** Opens an HTTP(S) or mailto link in the system's default app (see capabilities). */
export function openExternalUrl(url: string): Promise<void> {
  return openUrl(url);
}

/** A file type offered in a file picker, e.g. `{ name: "JSON", extensions: ["json"] }`. */
export interface FileFilter {
  name: string;
  extensions: string[];
}

/** Asks where to save a file (native picker); null if the user cancels. */
export function pickSavePath(options: { title: string; defaultPath?: string; filters?: FileFilter[] }): Promise<string | null> {
  return save(options);
}

/** Asks for one file or folder to open (native picker); null if the user cancels. */
export function pickOpenPath(options: { title: string; defaultPath?: string; filters?: FileFilter[]; directory?: boolean }): Promise<string | null> {
  return open({ directory: false, ...options, multiple: false });
}

/** Writes text to a file the user picked (`pickSavePath`), replacing what was there; readable by its owner only. */
export function saveTextFile(path: string, text: string): Promise<void> {
  return invoke("text_file_save", { path, text });
}

/** Privacy mode's salt for this run, the same in every Window (`privacy_salt`). */
export function privacySalt(): Promise<string> {
  return invoke<string>("privacy_salt");
}
