import type { TerminalProgress } from "@/features/terminal/terminal-progress";
import type { PaneStatus } from "./tab-status";

/** What a Terminal tab's title template can show; a missing or blank value counts as none. */
export interface TitleTemplateContext {
  /** The Host's name, or the Local terminal's label. */
  host?: string;
  /** The shell's current directory. */
  cwd?: string;
  /** The title set by the program running in the Terminal (OSC 0/2). */
  title?: string;
  /** The command line running now. */
  command?: string;
  /** The reported progress, already worded (`42%`). */
  progress?: string;
}

/** The names a template writes in braces; `dir` is the last part of `cwd`. */
export const titleTemplateVariables = ["host", "cwd", "dir", "title", "command", "progress"] as const;
export type TitleTemplateVariable = (typeof titleTemplateVariables)[number];

const variablePattern = new RegExp(`\\{(${titleTemplateVariables.join("|")})\\}`, "g");

function value(name: TitleTemplateVariable, context: TitleTemplateContext): string {
  const raw = name === "dir" ? context.cwd && directoryName(context.cwd) : context[name];
  return raw?.trim() ?? "";
}

/**
 * A tab title from a template such as `{dir} — {command}`. Text between two variables is a
 * separator, shown only when there is a value on both sides; of the separators around a variable
 * with no value, the one before the next value is kept. Text before the first and after the last
 * variable is kept when any variable has a value. Unknown `{names}` are plain text. Empty when no
 * variable has a value, so the caller can fall back to the automatic title.
 */
export function evaluateTitleTemplate(template: string, context: TitleTemplateContext): string {
  const parts = template.split(variablePattern);
  // split with one capture group alternates text and variable names: text, name, text, ..., text.
  if (parts.length === 1) return template.trim();
  let title = "";
  let any = false;
  for (let index = 1; index < parts.length; index += 2) {
    const shown = value(parts[index] as TitleTemplateVariable, context);
    if (!shown) continue;
    if (any) title += parts[index - 1];
    title += shown;
    any = true;
  }
  if (!any) return "";
  return `${parts[0]}${title}${parts.at(-1)}`.trim();
}

/** The last part of a path: `app` for `/var/www/app/`; `/` stays `/`. */
export function directoryName(path: string): string {
  const parts = path.split(/[/\\]/).filter(Boolean);
  return parts.at(-1) ?? path;
}

/** A progress report as a title shows it: its percentage, when the program gave one. */
export function progressText(progress: TerminalProgress | undefined): string | undefined {
  return progress && "value" in progress && progress.value !== undefined ? `${progress.value}%` : undefined;
}

/** What a Terminal pane reports beyond its layout, for a title template. */
export interface PaneTitleLive {
  /** The remote shell's reported directory; a Local terminal's comes from its pane. */
  cwd?: string;
  /** The command line running now. */
  command?: string;
  /** The reported progress, worded (`progressText`). */
  progress?: string;
}

/** A pane's template values from its status: the directory, the running command and progress. */
export function paneTitleLive(status: PaneStatus | undefined): PaneTitleLive {
  const running = status?.command && status.command.endedAt === undefined ? status.command.commandLine : undefined;
  return { cwd: status?.cwd, command: running, progress: progressText(status?.progress) };
}
