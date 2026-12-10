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

/** Line and column written after a path (sticky `/y` avoids O(N²) `text.slice(end)`). `underline` says whether they are part of the link. */
const positions: readonly { pattern: RegExp; firstChar: number; underline: boolean }[] = [
  { pattern: /:(\d+)(?::(\d+))?/y, firstChar: 58, underline: true }, // gcc, rustc, go, grep -n, rg --vimgrep, Node, Ruby
  { pattern: /\((\d+)(?:,\s*(\d+))?\)/y, firstChar: 40, underline: true }, // tsc, MSBuild
  { pattern: /", line (\d+)/y, firstChar: 34, underline: false }, // Python traceback
  { pattern: / line (\d+)/y, firstChar: 32, underline: false }, // Perl
];

const hasLetter = /\p{L}/u;
const hasPathContent = /[^/\\.~]/;

/**
 * Every file path in one logical line of output, in order, at most
 * `maxPathLinksPerLine`: compiler and interpreter locations (`path:line:column`,
 * `path(line,column)`, Python and Perl traces), search results, diff headers
 * and any other text that looks like a path with a directory in it. Whether
 * one exists is for the caller to check.
 */
export function findPathLinks(text: string): PathLink[] {
  const links: PathLink[] = [];
  const diff = text.startsWith("--- ") || text.startsWith("+++ ") || text.startsWith("diff --git ");
  candidates.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = candidates.exec(text)) !== null) {
    if (links.length >= maxPathLinksPerLine) break;
    const raw = match[0];
    const hasDirectory = raw.includes("/") || raw.includes("\\");
    if (!hasDirectory && !raw.includes(".")) continue;

    const start = match.index;
    let end = start + raw.length;
    while (end > start && text.charCodeAt(end - 1) === 46) end--;
    let written = end === start + raw.length ? raw : text.slice(start, end);
    // A URL's `//host/…` or a `host:/path` remote spec.
    if (written.startsWith("//") || (start > 0 && text.charCodeAt(start - 1) === 58)) continue;

    let numbers: RegExpExecArray | null = null;
    let underline = false;
    if (written.length === raw.length && end < text.length) {
      const nextChar = text.charCodeAt(end);
      for (let i = 0; i < positions.length; i++) {
        const spec = positions[i]!;
        if (spec.firstChar !== nextChar) continue;
        spec.pattern.lastIndex = end;
        const hit = spec.pattern.exec(text);
        if (hit) {
          numbers = hit;
          underline = spec.underline;
          break;
        }
      }
    }
    if (diff && (written.startsWith("a/") || written.startsWith("b/"))) written = written.slice(2);
    if (!hasDirectory && !(numbers && written.includes("."))) continue;
    if (!hasLetter.test(written) || !hasPathContent.test(written)) continue;
    if (numbers && underline) end += numbers[0].length;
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
