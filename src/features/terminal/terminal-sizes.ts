import { useSyncExternalStore } from "react";
import type { TerminalSize } from "@/lib/ipc/terminal";
import { createListeners } from "@/lib/utils";

/**
 * Each pane's Terminal size as its screen last measured it (`createScreenResizer`'s `onSize`),
 * for the status bar's readout of the focused Terminal.
 */
export function createTerminalSizes() {
  const sizes = new Map<string, TerminalSize>();
  const { subscribe, notify } = createListeners();
  return {
    set(paneId: string, size: TerminalSize) {
      const current = sizes.get(paneId);
      if (current?.cols === size.cols && current.rows === size.rows) return;
      sizes.set(paneId, { cols: size.cols, rows: size.rows });
      notify();
    },
    /** The pane's Terminal is gone. */
    delete(paneId: string) {
      if (sizes.delete(paneId)) notify();
    },
    get: (paneId: string): TerminalSize | undefined => sizes.get(paneId),
    subscribe,
  };
}

/** Every Terminal of this Window. */
export const terminalSizes = createTerminalSizes();

/** The size of the Terminal in `paneId`, once it has been measured. */
export function useTerminalSize(paneId: string | undefined): TerminalSize | undefined {
  return useSyncExternalStore(terminalSizes.subscribe, () => paneId === undefined ? undefined : terminalSizes.get(paneId));
}
