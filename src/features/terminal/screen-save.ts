import type { Terminal } from "@xterm/xterm";
import { pickSavePath, saveTextFile } from "@/lib/ipc/system";

const pad = (value: number, length = 2) => String(value).padStart(length, "0");

/** The suggested file name: the Terminal's label and the local time, e.g. `web-01-2026-11-29-090507.txt`. */
export function screenFileName(name: string, at: Date): string {
  // eslint-disable-next-line no-control-regex
  const safe = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-").replace(/^[\s.-]+|[\s.-]+$/g, "") || "terminal";
  const date = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  const time = `${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
  return `${safe}-${date}-${time}.txt`;
}

interface Options {
  /** The picker's title. */
  title: string;
  /** What the suggested file name starts with: the shown Terminal label (never an address in privacy mode). */
  name: string;
  /** The Terminal's whole text (`screenText`, or `CommandMarks.screenText` to include folded output). */
  read(): string;
}

/**
 * Asks where to save, then writes the Terminal's whole text there as it stands once
 * every output received so far is on the screen. Output keeps flowing to the Terminal
 * meanwhile; nothing is held back. Gives the path, or `null` when the picker was cancelled.
 */
export async function saveScreenAsText(xterm: Terminal, { title, name, read }: Options): Promise<string | null> {
  const path = await pickSavePath({
    title,
    defaultPath: screenFileName(name, new Date()),
    filters: [{ name: "Text", extensions: ["txt"] }],
  });
  if (path === null) return null;
  await new Promise<void>((resolve) => xterm.write("", resolve));
  await saveTextFile(path, read());
  return path;
}
