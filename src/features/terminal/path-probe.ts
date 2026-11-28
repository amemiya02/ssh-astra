import type { ProbedPath } from "@/lib/ipc/files";
import { maxPathLinksPerLine } from "./path-links";

export type { ProbedPath };

/** Asks the file system about several paths at once: each one's entry, or `null` if it is missing. */
export type CheckPaths = (paths: string[]) => Promise<(ProbedPath | null)[]>;

/** Remembered answers at most; the oldest go first. */
const maxCached = 500;

/**
 * Which of a line's link candidates exist, remembering each answer (found or
 * missing) for `ttl` ms so hovering over output does not ask again. One call
 * checks at most `maxPathLinksPerLine` paths; any more count as missing. A
 * failed check (e.g. no Connection) counts as missing and is not remembered.
 */
export function createPathProbe(check: CheckPaths, { ttl = 10_000, now = Date.now }: { ttl?: number; now?: () => number } = {}) {
  const cache = new Map<string, { at: number; result: Promise<ProbedPath | null> }>();

  const fresh = (path: string) => {
    const entry = cache.get(path);
    if (entry && now() - entry.at < ttl) return entry.result;
    cache.delete(path);
  };

  return (paths: string[]): Promise<(ProbedPath | null)[]> => {
    const checked = paths.slice(0, maxPathLinksPerLine);
    const missing = [...new Set(checked.filter((path) => fresh(path) === undefined))];
    if (missing.length > 0) {
      const batch = check(missing);
      const at = now();
      missing.forEach((path, i) => {
        const entry = { at, result: batch.then((found) => found[i] ?? null) };
        cache.set(path, entry);
        entry.result.catch(() => {
          if (cache.get(path) === entry) cache.delete(path);
        });
      });
    }
    const results = paths.map((path, i) => i < checked.length ? fresh(path)!.catch(() => null) : null);
    while (cache.size > maxCached) cache.delete(cache.keys().next().value!);
    return Promise.all(results);
  };
}

export type PathProbe = ReturnType<typeof createPathProbe>;
