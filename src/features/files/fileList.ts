import i18n from "@/i18n";
import type { FileEntry } from "@/lib/ipc/files";

/** The File panel's sortable columns. */
export type SortKey = "name" | "size" | "modified" | "permissions";
export interface FileSort {
  key: SortKey;
  direction: "asc" | "desc";
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const byName = (a: FileEntry, b: FileEntry) => collator.compare(a.name, b.name) || (a.name < b.name ? -1 : 1);

const column: Record<Exclude<SortKey, "name">, (entry: FileEntry) => number> = {
  size: (e) => e.size,
  modified: (e) => e.modified ?? -Infinity,
  permissions: (e) => e.permissions ?? -1,
};

/** Directories, and symlinks to them, open on double-click and sort before files. */
export function isDirLike(entry: FileEntry): boolean {
  return entry.kind === "dir" || (entry.kind === "symlink" && entry.linkTarget === "dir");
}

/** Files, and symlinks to them, open in the user's editor on double-click. */
export function isFileLike(entry: FileEntry): boolean {
  return entry.kind === "file" || (entry.kind === "symlink" && entry.linkTarget === "file");
}

const extensions = {
  archive: ["7z", "bz2", "gz", "rar", "tar", "tbz", "tgz", "txz", "xz", "zip", "zst"],
  image: ["avif", "bmp", "gif", "heic", "ico", "jpeg", "jpg", "png", "svg", "tiff", "webp"],
  code: ["bash", "c", "cpp", "css", "go", "h", "html", "java", "js", "json", "jsx", "php", "py", "rb", "rs", "sh", "sql", "toml", "ts", "tsx", "xml", "yaml", "yml", "zsh"],
  document: ["csv", "doc", "docx", "log", "md", "odt", "pdf", "rst", "rtf", "txt"],
  media: ["aac", "avi", "flac", "m4a", "mkv", "mov", "mp3", "mp4", "ogg", "opus", "wav", "webm"],
};
type RegularFileIcon = keyof typeof extensions;
type FileIconKind = "folder" | "folderLink" | "fileLink" | "file" | RegularFileIcon;
const extensionIcons = new Map(
  (Object.keys(extensions) as RegularFileIcon[]).flatMap((kind) =>
    extensions[kind].map((extension) => [extension, kind] as const),
  ),
);

/** Classifies a row for display using only its entry kind and filename. */
export function fileIconKind(entry: FileEntry): FileIconKind {
  if (entry.kind === "dir") return "folder";
  if (entry.kind === "symlink") return isDirLike(entry) ? "folderLink" : "fileLink";
  if (entry.kind !== "file") return "file";
  const dot = entry.name.lastIndexOf(".");
  return dot > 0 ? extensionIcons.get(entry.name.slice(dot + 1).toLowerCase()) ?? "file" : "file";
}

/**
 * The rows the File panel shows, in order: directories first, then files, each sorted by
 * `sort` (ties by name); dotfiles only with `showHidden`.
 */
export function shownEntries(
  entries: readonly FileEntry[], sort: FileSort, showHidden: boolean, revealed: string | null = null,
): FileEntry[] {
  const sign = sort.direction === "asc" ? 1 : -1;
  const value = sort.key === "name" ? null : column[sort.key];
  const compare = (a: FileEntry, b: FileEntry) =>
    value ? sign * (value(a) - value(b)) || byName(a, b) : sign * byName(a, b);
  return entries
    .filter((entry) => showHidden || entry.name === revealed || !entry.name.startsWith("."))
    .sort((a, b) => Number(isDirLike(b)) - Number(isDirLike(a)) || compare(a, b));
}

/** The entries whose names contain `filter`, ignoring case (all of them for an empty filter). */
export function matchingEntries<T extends Pick<FileEntry, "name">>(entries: readonly T[], filter: string): readonly T[] {
  const query = filter.toLocaleLowerCase();
  return query === "" ? entries : entries.filter(({ name }) => name.toLocaleLowerCase().includes(query));
}

/** `$NAME` or `${NAME}`: a letter or `_`, then letters, digits or `_`. Anything else stays as typed. */
const pathVariable = /\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})/g;

/** The environment variables a typed path names, in order, each once. */
export function pathVariables(text: string): string[] {
  return [...new Set([...text.matchAll(pathVariable)].map((match) => match[1] ?? match[2]!))];
}

/** `text` with every variable replaced by its value, used as plain text (never expanded again). */
export function expandPathVariables(text: string, values: ReadonlyMap<string, string>): string {
  return text.replace(pathVariable, (whole, bare?: string, braced?: string) => values.get(bare ?? braced!) ?? whole);
}

/** The directory above `path`; the root is its own parent. */
export function parentPath(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const cut = trimmed.lastIndexOf("/");
  return cut <= 0 ? "/" : trimmed.slice(0, cut);
}

/** The last part of an absolute path (`/` for the root). */
export function baseName(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1) || "/";
}

/**
 * `name`, or the first `name (n)` (the number before the extension, as the core's `numbered_name`)
 * not in `taken`: what a copy beside its source is called.
 */
export function freeName(name: string, taken: ReadonlySet<string>): string {
  const dot = name.lastIndexOf(".");
  for (let n = 0; ; n++) {
    const candidate = n === 0 ? name : dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** `name` inside the directory `dir`. */
export function childPath(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

const typeLetter: Record<FileEntry["kind"], string> = { dir: "d", symlink: "l", file: "-", other: "?" };

/** `drwxr-xr-x`, as `ls -l` shows it; empty when the server did not say. */
export function formatPermissions(entry: FileEntry): string {
  const mode = entry.permissions;
  if (mode === null) return "";
  const triple = (shift: number, special: boolean, specialChar: string) => {
    const bits = (mode >> shift) & 7;
    const exec = bits & 1;
    const x = special ? (exec ? specialChar : specialChar.toUpperCase()) : exec ? "x" : "-";
    return `${bits & 4 ? "r" : "-"}${bits & 2 ? "w" : "-"}${x}`;
  };
  return (
    typeLetter[entry.kind] +
    triple(6, (mode & 0o4000) !== 0, "s") +
    triple(3, (mode & 0o2000) !== 0, "s") +
    triple(0, (mode & 0o1000) !== 0, "t")
  );
}

/** The new sibling folder for a supported archive. */
export function archiveFolderName(name: string): string | null {
  const suffix = /\.(?:tar\.gz|tgz|tar|zip)$/i.exec(name);
  if (suffix === null || suffix.index + suffix[0].length !== name.length) return null;
  const folder = name.slice(0, suffix.index);
  return folder === "" || folder === "." || folder === ".." ? null : folder;
}

/** Why `name` cannot be given to a new or renamed entry in a directory holding `existing`. */
export type NameProblem = "empty" | "slash" | "dots" | "taken";

/** `current` is the entry's own name when renaming (keeping it is fine). */
export function nameProblem(name: string, existing: readonly string[], current?: string): NameProblem | null {
  if (name.trim() === "") return "empty";
  if (name.includes("/")) return "slash";
  if (name === "." || name === "..") return "dots";
  if (name !== current && existing.includes(name)) return "taken";
  return null;
}

/** `755` or `0644` (special bits: `1777`) as permission bits; `null` unless 3–4 octal digits. */
export function parseOctalMode(text: string): number | null {
  const trimmed = text.trim();
  return /^[0-7]{3,4}$/.test(trimmed) ? parseInt(trimmed, 8) : null;
}

/** Permission bits as `chmod` takes them: `755`, or `4755` with special bits. */
export function octalMode(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(3, "0");
}

const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];

/**
 * `1.5 KiB`: counted in 1024s and named so (IEC units), at most one decimal, the number
 * written as `locale` (the UI language by default) writes it.
 */
export function formatSize(bytes: number, locale: string | undefined = i18n.resolvedLanguage): string {
  const digits = (unit: number) => (unit === 0 ? 0 : 1);
  const shown = (value: number, unit: number) => Math.round(value * 10 ** digits(unit)) / 10 ** digits(unit);
  let value = Math.max(0, bytes);
  let unit = 0;
  // `1023.96 KiB` would show as `1024 KiB`: that is `1 MiB`.
  while (unit < units.length - 1 && shown(value, unit) >= 1024) {
    value /= 1024;
    unit += 1;
  }
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: digits(unit) });
  return `${number.format(value)} ${units[unit]}`;
}

/** `1.5 KiB/s`, in the units of {@link formatSize}. */
export function formatSpeed(bytesPerSecond: number, locale: string | undefined = i18n.resolvedLanguage): string {
  return `${formatSize(bytesPerSecond, locale)}/s`;
}

/** The rows `[start, end)` a fixed-row-height list renders: those in view plus `overscan` either side. */
export function visibleRows({
  scrollTop,
  viewport,
  rowHeight,
  count,
  overscan,
}: {
  scrollTop: number;
  viewport: number;
  rowHeight: number;
  count: number;
  overscan: number;
}): { start: number; end: number } {
  const first = Math.floor(scrollTop / rowHeight);
  const last = Math.ceil((scrollTop + viewport) / rowHeight);
  return { start: Math.max(0, Math.min(count, first - overscan)), end: Math.min(count, last + overscan) };
}
