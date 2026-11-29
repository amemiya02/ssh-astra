import { readCommandError, type CommandError } from "@/lib/ipc/connect";
import { maxEditSize } from "@/lib/ipc/edit";
import type { FileEntry } from "@/lib/ipc/files";
import { childPath, isFileLike } from "./fileList";

/** The largest file the preview reads: the Remote edit limit. */
export const maxPreviewSize = maxEditSize;

/** How much of a file is checked for NUL bytes, as Remote edit does. */
const binarySniff = 8 * 1024;

/** Images the web view draws, by extension. */
const imageTypes: Record<string, string> = {
  avif: "image/avif",
  bmp: "image/bmp",
  gif: "image/gif",
  ico: "image/x-icon",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  svg: "image/svg+xml",
  webp: "image/webp",
};

/** Markdown files, by extension: rendered rather than shown as text. */
const markdownExtensions = new Set(["markdown", "md", "mdown", "mkd", "mkdn"]);

/** What the preview shows for the selected file. */
export type FilePreview =
  | { state: "loading"; path: string; name: string }
  | { state: "text"; path: string; name: string; text: string }
  | { state: "image"; path: string; name: string; type: string; bytes: Uint8Array }
  /** Rendered with nothing from outside the text: no HTML, scripts, images or remote loads. */
  | { state: "markdown"; path: string; name: string; text: string }
  /** Drawn page by page from these bytes; whether they are a PDF is found out then. */
  | { state: "pdf"; path: string; name: string; bytes: Uint8Array }
  /** Over `maxPreviewSize`: never read. */
  | { state: "tooLarge"; path: string; name: string }
  /** Not an image, and a NUL byte near the start: not shown as text. */
  | { state: "binary"; path: string; name: string }
  | { state: "failed"; path: string; name: string; error: CommandError };

/** A file name's extension in lower case, or `""` without one (a leading dot is no extension). */
function extension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** The image type a file's name says it holds, or `null` for anything else. */
export function imageType(name: string): string | null {
  return imageTypes[extension(name)] ?? null;
}

/** A NUL byte in the first 8 KiB: the file is not text. */
export function looksBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, binarySniff).includes(0);
}

/** The one file a preview is for: exactly one selected file (or link to one) in the folder shown. */
export function previewTarget(
  path: string | null, entries: readonly FileEntry[], selection: ReadonlySet<string>,
): { path: string; entry: FileEntry } | null {
  if (path === null || selection.size !== 1) return null;
  const [name] = selection;
  const entry = entries.find((e) => e.name === name);
  return entry && isFileLike(entry) ? { path: childPath(path, entry.name), entry } : null;
}

/** Turns a file's bytes into what the preview shows. */
export function previewOf(path: string, name: string, bytes: Uint8Array): FilePreview {
  const type = imageType(name);
  if (type) return { state: "image", path, name, type, bytes };
  const ext = extension(name);
  if (ext === "pdf") return { state: "pdf", path, name, bytes };
  if (looksBinary(bytes)) return { state: "binary", path, name };
  const text = new TextDecoder().decode(bytes);
  return markdownExtensions.has(ext) ? { state: "markdown", path, name, text } : { state: "text", path, name, text };
}

/** What a failed read shows: `tooLarge` (a link's target over the limit) has its own state. */
export function failedPreview(path: string, name: string, failure: unknown): FilePreview {
  const error = readCommandError(failure);
  return error.kind === "tooLarge" ? { state: "tooLarge", path, name } : { state: "failed", path, name, error };
}
