import type { TFunction } from "i18next";
import type { TerminalProgress } from "@/features/terminal/terminal-progress";

/** What one pane of a tab contributes to the tab's status. */
export interface PaneStatus {
  /** A sign-in question for its Connection waits for an answer. */
  needsInput?: boolean;
  /** The newest progress its program reported. */
  progress?: TerminalProgress;
  /** Its newest Command mark: running while `endedAt` is missing. */
  command?: { endedAt?: number; exitCode?: number; commandLine?: string };
  /** The directory its remote shell last reported, for a title template. */
  cwd?: string;
}

/** The one status a tab shows, most urgent first. */
export type TabCommandStatus =
  | { kind: "needsInput" }
  | { kind: "failed"; exitCode: number }
  | { kind: "running"; progress?: TerminalProgress }
  | { kind: "progress"; progress: TerminalProgress }
  | { kind: "succeeded" }
  | { kind: "newOutput" };

const priority: readonly TabCommandStatus["kind"][] = ["needsInput", "failed", "running", "progress", "succeeded", "newOutput"];

/** How much of the tab the user has seen. */
export interface TabSeen {
  /** A Terminal in it wrote output while it was in the background. */
  unread: boolean;
  /** Commands that ended at or before this time (epoch ms) were seen. */
  acknowledgedAt: number;
  /** The tab is focused and its status has been shown long enough: only what is still happening stays. */
  watched: boolean;
}

/** The tab's status from its panes: needs input > failed > running > progress > succeeded > new output. */
export function tabCommandStatus(panes: readonly PaneStatus[], seen: TabSeen): TabCommandStatus | null {
  const progress = panes.find((pane) => pane.progress)?.progress;
  const candidates: TabCommandStatus[] = [];
  if (panes.some((pane) => pane.needsInput)) candidates.push({ kind: "needsInput" });
  if (progress) candidates.push({ kind: "progress", progress });
  if (!seen.watched) {
    for (const { command } of panes) {
      if (!command) continue;
      if (command.endedAt === undefined) {
        candidates.push(progress ? { kind: "running", progress } : { kind: "running" });
      } else if (command.exitCode !== undefined && command.endedAt > seen.acknowledgedAt) {
        candidates.push(command.exitCode === 0 ? { kind: "succeeded" } : { kind: "failed", exitCode: command.exitCode });
      }
    }
    if (seen.unread) candidates.push({ kind: "newOutput" });
  }
  return strongestTabStatus(candidates);
}

/** The most urgent of several statuses, e.g. of the tabs in a folded Host group. */
export function strongestTabStatus(statuses: readonly (TabCommandStatus | null)[]): TabCommandStatus | null {
  let strongest: TabCommandStatus | null = null;
  for (const status of statuses) {
    if (status && (!strongest || priority.indexOf(status.kind) < priority.indexOf(strongest.kind))) strongest = status;
  }
  return strongest;
}

function progressLabel(progress: TerminalProgress, t: TFunction): string {
  switch (progress.state) {
    case "normal": return t("tabs.commandStatus.progress", { percent: progress.value });
    case "indeterminate": return t("tabs.commandStatus.progressIndeterminate");
    case "error": return t("tabs.commandStatus.progressError");
    case "paused": return t("tabs.commandStatus.progressPaused");
  }
}

/** The words for a tab's status, for its tooltip and accessible label. */
export function tabStatusLabels(status: TabCommandStatus | null, t: TFunction): string[] {
  switch (status?.kind) {
    case undefined: return [];
    case "needsInput": return [t("tabs.commandStatus.needsInput")];
    case "failed": return [t("tabs.commandStatus.failed", { code: status.exitCode })];
    case "succeeded": return [t("tabs.commandStatus.succeeded")];
    case "newOutput": return [t("tabs.unreadOutput")];
    case "progress": return [progressLabel(status.progress, t)];
    case "running": return [t("tabs.commandStatus.running"), ...(status.progress ? [progressLabel(status.progress, t)] : [])];
  }
}
