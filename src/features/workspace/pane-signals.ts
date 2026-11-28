import type { TerminalProgress } from "@/features/terminal/terminal-progress";

/** Reported progress goes away when its program stops updating it for this long. */
export const progressTimeout = 5000;

export interface PaneSignal {
  needsInput?: boolean;
  progress?: TerminalProgress;
  /** The directory its remote shell last reported. */
  cwd?: string;
  /** A full-screen program has the alternate screen. */
  alternateScreen?: boolean;
}

/** What a Terminal pane reports to its tab beside its Command marks (status, title), by pane id. */
export function createPaneSignals() {
  const signals = new Map<string, PaneSignal>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((listener) => listener());

  const set = (paneId: string, next: PaneSignal) => {
    if (next.needsInput || next.progress || next.cwd || next.alternateScreen) signals.set(paneId, next);
    else signals.delete(paneId);
    changed();
  };

  const stopTimer = (paneId: string) => {
    clearTimeout(timers.get(paneId));
    timers.delete(paneId);
  };

  return {
    get(paneId: string): PaneSignal | undefined {
      return signals.get(paneId);
    },
    needsInput(paneId: string, waiting: boolean) {
      const current = signals.get(paneId);
      if (Boolean(current?.needsInput) === waiting) return;
      set(paneId, { ...current, needsInput: waiting });
    },
    /** A progress report from the program; `null` removes it. */
    progress(paneId: string, progress: TerminalProgress | null) {
      stopTimer(paneId);
      if (progress) {
        timers.set(paneId, setTimeout(() => {
          timers.delete(paneId);
          set(paneId, { ...signals.get(paneId), progress: undefined });
        }, progressTimeout));
      }
      const current = signals.get(paneId);
      if (!progress && !current?.progress) return;
      set(paneId, { ...current, progress: progress ?? undefined });
    },
    /** The shell reported its directory; `undefined` forgets it (the Terminal went away). */
    cwd(paneId: string, path: string | undefined) {
      const current = signals.get(paneId);
      if (current?.cwd === path) return;
      set(paneId, { ...current, cwd: path });
    },
    alternateScreen(paneId: string, on: boolean) {
      const current = signals.get(paneId);
      if (Boolean(current?.alternateScreen) === on) return;
      set(paneId, { ...current, alternateScreen: on });
    },
    remove(paneId: string) {
      stopTimer(paneId);
      if (signals.delete(paneId)) changed();
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export type PaneSignals = ReturnType<typeof createPaneSignals>;

/** Every Terminal pane's signals in this Window. */
export const paneSignals = createPaneSignals();
