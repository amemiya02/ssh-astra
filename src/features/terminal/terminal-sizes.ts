import { useSyncExternalStore } from "react";
import type { TerminalSize } from "@/lib/ipc/terminal";

/**
 * Each pane's Terminal size as its screen last measured it (`createScreenResizer`'s `onSize`),
 * for the status bar's readout of the focused Terminal.
 */
export function createTerminalSizes() {
  const sizes = new Map<string, TerminalSize>();
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((listener) => listener());
  return {
    set(paneId: string, size: TerminalSize) {
      const current = sizes.get(paneId);
      if (current?.cols === size.cols && current.rows === size.rows) return;
      sizes.set(paneId, { cols: size.cols, rows: size.rows });
      changed();
    },
    /** The pane's Terminal is gone. */
    delete(paneId: string) {
      if (sizes.delete(paneId)) changed();
    },
    get: (paneId: string): TerminalSize | undefined => sizes.get(paneId),
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Every Terminal of this Window. */
export const terminalSizes = createTerminalSizes();

/** The size of the Terminal in `paneId`, once it has been measured. */
export function useTerminalSize(paneId: string | undefined): TerminalSize | undefined {
  return useSyncExternalStore(terminalSizes.subscribe, () => paneId === undefined ? undefined : terminalSizes.get(paneId));
}
