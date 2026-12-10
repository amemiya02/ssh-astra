import { useTranslation } from "react-i18next";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import { commandMarkState, formatCommandDuration } from "./command-decorations";
import type { CommandMark } from "./command-marks";

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** When a command started, how long it took and its exit code; shown beside its mark. Privacy mode shows stand-ins for addresses. */
export function CommandMarkTooltip({ mark, left, top }: { mark: CommandMark; left: number; top: number }) {
  const { t, i18n } = useTranslation();
  const privacy = usePrivacy();
  const started = new Date(mark.startedAt);
  const time = new Intl.DateTimeFormat(i18n.language, sameDay(started, new Date())
    ? { timeStyle: "medium" }
    : { dateStyle: "short", timeStyle: "medium" }).format(started);
  const state = commandMarkState(mark);
  const details = [
    t("terminal.commandMark.started", { time }),
    mark.endedAt === undefined
      ? t("terminal.commandMark.running")
      : t("terminal.commandMark.took", { duration: formatCommandDuration(mark.endedAt - mark.startedAt) }),
  ];
  if (state === "success" || state === "failure") details.push(t("terminal.commandMark.exitCode", { code: mark.exitCode }));
  if (state === "interrupted") details.push(t("terminal.commandMark.noExitCode"));
  return (
    <div
      role="tooltip"
      className="pointer-events-none absolute z-10 w-fit max-w-[min(32rem,calc(100%-2rem))] rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-overlay"
      style={{ left, top }}
    >
      {mark.commandLine && <div dir="ltr" className="truncate font-mono">{privacy.text(mark.commandLine)}</div>}
      <div className="text-muted-foreground">{details.join(" · ")}</div>
    </div>
  );
}
