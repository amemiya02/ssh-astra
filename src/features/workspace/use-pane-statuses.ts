import { useMemo, useSyncExternalStore } from "react";
import { commandOutlines } from "@/features/terminal/command-outline";
import { shellIntegration } from "@/features/terminal/shellIntegration";
import { paneSignals } from "./pane-signals";
import type { PaneStatus } from "./tab-status";
import type { TerminalActivity } from "./tabs";

/** A pane's status right now, outside React. */
export function paneStatus(paneId: string): PaneStatus {
  const newest = commandOutlines.get(paneId)?.marks.commands().at(-1);
  const signal = paneSignals.get(paneId);
  return {
    needsInput: signal?.needsInput,
    progress: signal?.progress,
    command: newest && { endedAt: newest.endedAt, exitCode: newest.exitCode, commandLine: newest.commandLine ?? undefined },
    cwd: signal?.cwd,
  };
}

/** What a Terminal pane is doing right now, for the close confirmation (`countTerminalsClosing`). */
export function terminalActivity(paneId: string): TerminalActivity {
  const { command } = paneStatus(paneId);
  return {
    shellIntegration: shellIntegration.get(paneId).status === "available",
    commandRunning: command !== undefined && command.endedAt === undefined,
    alternateScreen: paneSignals.get(paneId)?.alternateScreen === true,
  };
}

/** Follows the Command marks and signals of these panes. */
function createPaneStatusView(paneIds: readonly string[]) {
  const read = () => new Map(paneIds.map((id) => [id, paneStatus(id)]));
  let snapshot: ReadonlyMap<string, PaneStatus> = read();
  return {
    read: () => snapshot,
    subscribe(changed: () => void): () => void {
      const update = () => {
        snapshot = read();
        changed();
      };
      let stopMarks: (() => void)[] = [];
      const watchMarks = () => {
        stopMarks.forEach((stop) => stop());
        stopMarks = paneIds.flatMap((id) => {
          const source = commandOutlines.get(id);
          return source ? [source.marks.subscribe(update)] : [];
        });
      };
      watchMarks();
      const stopOutlines = commandOutlines.subscribe(() => {
        watchMarks();
        update();
      });
      const stopSignals = paneSignals.subscribe(update);
      snapshot = read();
      return () => {
        stopMarks.forEach((stop) => stop());
        stopOutlines();
        stopSignals();
      };
    },
  };
}

/** Each pane's status for its tab: its newest Command mark, pending sign-in question, progress and directory. */
export function usePaneStatuses(paneIds: readonly string[]): ReadonlyMap<string, PaneStatus> {
  const key = paneIds.join("\n");
  const view = useMemo(() => createPaneStatusView(key === "" ? [] : key.split("\n")), [key]);
  return useSyncExternalStore(view.subscribe, view.read);
}
