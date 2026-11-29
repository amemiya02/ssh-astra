import { createStore, type StoreApi } from "zustand/vanilla";
import type { FileBrowserStore } from "./fileBrowsers";
import type { Navigation } from "./fileBrowserStore";
import { childPath, isDirLike, parentPath } from "./fileList";

export type LinkedSide = "local" | "remote";

/** Why linked browsing stopped following: the other `side` has no folder `folder`, is at its top, or could not list. */
export type LinkPause =
  | { side: LinkedSide; reason: "missing"; folder: string }
  | { side: LinkedSide; reason: "top" }
  | { side: LinkedSide; reason: "failed" };

export interface LinkedBrowsingState {
  /** `paused`: on, but not following until `toggle` resumes it. */
  mode: "off" | "on" | "paused";
  pause: LinkPause | null;
  /** Off → on, on → off, paused → on (following again from where both panels are). */
  toggle(): void;
  /** Stops listening to the panels. */
  dispose(): void;
}

/**
 * Linked browsing of an SFTP tab's local and remote panels: while on, entering a folder on one
 * side enters the folder of the same name on the other, and going up (by any number of levels)
 * goes up as far there. Other jumps (path bar, bookmarks, home) move only their own side. When
 * the other side cannot follow, linked browsing pauses and says why.
 */
export function createLinkedBrowsing(
  panels: Record<LinkedSide, FileBrowserStore>,
  linked: boolean,
): StoreApi<LinkedBrowsingState> {
  return createStore<LinkedBrowsingState>()((set, get) => {
    /** Follows run one after another, each on the other panel's settled listing. */
    let queue = Promise.resolve();
    let disposed = false;

    const follow = async (side: LinkedSide, { from, to, entered }: Navigation) => {
      if (disposed || get().mode !== "on" || from === null) return;
      const otherSide: LinkedSide = side === "local" ? "remote" : "local";
      const other = panels[otherSide];
      const { phase, path, entries } = other.getState();
      if (phase !== "open" || path === null) return;
      const pause = (reason: LinkPause) => {
        if (get().mode === "on") set({ mode: "paused", pause: reason });
      };

      let target: string;
      const folder = entered ?? (parentOf(to) === from ? to.slice(to.lastIndexOf("/") + 1) : undefined);
      if (folder !== undefined) {
        if (!entries.some((entry) => entry.name === folder && isDirLike(entry))) {
          pause({ side: otherSide, reason: "missing", folder });
          return;
        }
        target = childPath(path, folder);
      } else {
        const levels = levelsUp(from, to);
        if (levels === 0) return;
        let up: string | null = path;
        for (let level = 0; level < levels && up !== null; level++) up = parentOf(up);
        if (up === null) {
          pause({ side: otherSide, reason: "top" });
          return;
        }
        target = up;
      }
      await other.getState().navigate(target, "linked");
      const after = other.getState();
      if (after.error !== null && after.path === path) pause({ side: otherSide, reason: "failed" });
    };

    const stops = (Object.keys(panels) as LinkedSide[]).map((side) =>
      panels[side].subscribe(({ navigation }, previous) => {
        if (navigation === null || navigation === previous.navigation) return;
        queue = queue.then(() => follow(side, navigation));
      }));

    return {
      mode: linked ? "on" : "off",
      pause: null,
      toggle() {
        set({ mode: get().mode === "on" ? "off" : "on", pause: null });
      },
      dispose() {
        disposed = true;
        for (const stop of stops) stop();
      },
    };
  });
}

/** The folder above `path`, `null` at a top (`/`, or a Windows drive like `C:/`). */
function parentOf(path: string): string | null {
  if (/^(?:[A-Za-z]:)?\/*$/.test(path)) return null;
  const parent = parentPath(path);
  return /^[A-Za-z]:$/.test(parent) ? `${parent}/` : parent;
}

/** How many levels `to` is above `from`; 0 when it is not one of its folders above. */
function levelsUp(from: string, to: string): number {
  let levels = 0;
  for (let path: string | null = from; path !== null; path = parentOf(path), levels++) {
    if (path === to) return levels;
  }
  return 0;
}
