/** A file path found in a line of Terminal output, with the line and column it names. */
export interface PathLink {
  /** The underlined text: `start` inclusive, `end` exclusive, in UTF-16 units of the line. */
  start: number;
  end: number;
  /** As written, without a diff's `a/` / `b/` prefix: absolute, `~/…`, or relative. */
  path: string;
  line?: number;
  column?: number;
}

/** At most this many paths per line are linked (each one costs an existence check); `MAX_PROBED_PATHS` in the core. */
export const maxPathLinksPerLine = 10;

// A run of path characters, optionally after a Windows drive.
const candidates = /(?:[A-Za-z]:[\\/])?[^\s"'`()<>[\]{}|;,:=*?]+/gu;

/** Line and column written after a path. `underline` says whether they are part of the link. */
const positions: { pattern: RegExp; underline: boolean }[] = [
  { pattern: /^:(\d+)(?::(\d+))?/, underline: true }, // gcc, rustc, go, grep -n, rg --vimgrep, Node, Ruby
  { pattern: /^\((\d+)(?:,\s*(\d+))?\)/, underline: true }, // tsc, MSBuild
  { pattern: /^", line (\d+)/, underline: false }, // Python traceback
  { pattern: /^ line (\d+)/, underline: false }, // Perl
];

const diffHeader = /^(?:--- |\+\+\+ |diff --git )/;

/**
 * Every file path in one logical line of output, in order, at most
 * `maxPathLinksPerLine`: compiler and interpreter locations (`path:line:column`,
 * `path(line,column)`, Python and Perl traces), search results, diff headers
 * and any other text that looks like a path with a directory in it. Whether
 * one exists is for the caller to check.
 */
export function findPathLinks(text: string): PathLink[] {
  const links: PathLink[] = [];
  const diff = diffHeader.test(text);
  for (const match of text.matchAll(candidates)) {
    if (links.length >= maxPathLinksPerLine) break;
    const start = match.index;
    let written = match[0].replace(/\.+$/, "");
    let end = start + written.length;
    // A URL's `//host/…` or a `host:/path` remote spec.
    if (written.startsWith("//") || text[start - 1] === ":") continue;
    const after = text.slice(end);
    const position = written.length === match[0].length ? positions.find(({ pattern }) => pattern.test(after)) : undefined;
    const numbers = position && after.match(position.pattern);
    if (diff && /^[ab]\//.test(written)) written = written.slice(2);
    const hasDirectory = /[/\\]/.test(written);
    if (!/\p{L}/u.test(written) || !/[^/\\.~]/.test(written)) continue;
    if (!hasDirectory && !(numbers && written.includes("."))) continue;
    if (numbers && position.underline) end += numbers[0].length;
    links.push({
      start,
      end,
      path: written,
      ...(numbers?.[1] !== undefined && { line: Number(numbers[1]) }),
      ...(numbers?.[2] !== undefined && { column: Number(numbers[2]) }),
    });
  }
  return links;
}

const windowsPath = /^[A-Za-z]:[\\/]/;

function normalize(segments: string[], separator: string, root: string): string {
  const kept: string[] = [];
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") kept.pop();
    else kept.push(segment);
  }
  return root + kept.join(separator);
}

/**
 * `path` as the file system should look it up: absolute and normalized, joined
 * to `directory` when relative, or left as `~/…` for the file system to expand.
 * Undefined for a relative path with no directory to resolve it against.
 */
export function resolveLinkPath(path: string, directory: string | undefined): string | undefined {
  if (path === "~" || path.startsWith("~/")) return path;
  if (windowsPath.test(path)) return path;
  if (path.startsWith("/")) return normalize(path.split("/"), "/", "/");
  if (directory === undefined) return undefined;
  if (windowsPath.test(directory)) {
    const [drive, ...rest] = `${directory}\\${path}`.split(/[\\/]/);
    return normalize(rest, "\\", `${drive}\\`);
  }
  return normalize(`${directory}/${path}`.split("/"), "/", "/");
}
