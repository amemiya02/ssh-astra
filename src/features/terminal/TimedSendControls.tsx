import { ListOrdered, Timer } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { ContextMenuItem } from "@/components/ui/context-menu";
import { Input } from "@/components/ui/input";
import type { Broadcast } from "@/features/workspace/broadcast";
import { requestTimedSend, useTakesInput, useTimedSendRun, type TimedSendRun } from "./timed-send-runs";

/** The Terminal menu's entry; the dialog starts with the selection as its text. */
export function TimedSendMenuItem({ broadcast, paneId, browsing, selection, onOpen }: {
  broadcast: Broadcast;
  paneId: string;
  browsing: boolean;
  selection(): string;
  onOpen(): void;
}) {
  const { t } = useTranslation();
  const takesInput = useTakesInput(broadcast, paneId);
  return (
    <ContextMenuItem disabled={browsing || !takesInput} onSelect={() => {
      onOpen();
      requestTimedSend({ paneId, text: selection() });
    }}>
      <Timer />{t("terminal.timedSend.menu")}
    </ContextMenuItem>
  );
}

/** Over a Terminal a timed send or a multi-step Snippet types into: how far it got, a Snippet's question, and Stop. */
export function TimedSendProgress({ paneId, onAnswered }: { paneId: string | undefined; onAnswered?(): void }) {
  const { t } = useTranslation();
  const run = useTimedSendRun(paneId);
  if (!run) return null;
  const { snippet } = run;
  const stop = (
    <Button variant="outline" size="xs" onMouseDown={(event) => event.preventDefault()} onClick={run.cancel}>
      {t("terminal.timedSend.stop")}
    </Button>
  );
  return (
    <div role="status" className="bg-popover text-popover-foreground shadow-overlay absolute top-2 left-3 z-10 grid max-w-[calc(100%-1.5rem)] gap-2 rounded-lg border py-1 pr-1 pl-2.5 text-xs tabular-nums">
      <div className="flex min-w-0 items-center gap-2">
        {snippet ? <ListOrdered aria-hidden className="text-primary size-3.5 shrink-0" /> : <Timer aria-hidden className="text-primary size-3.5 shrink-0" />}
        <span className="truncate">
          {snippet
            ? t("snippets.steps.progress", { name: snippet.name, step: run.sent + 1, total: run.total })
            : t("terminal.timedSend.progress", { sent: run.sent, total: run.total })}
          {snippet?.step.type === "waitOutput" && !snippet.question && (
            <span className="text-muted-foreground"> · {t("snippets.steps.waitingOutput", { text: snippet.step.text })}</span>
          )}
          {snippet?.step.type === "waitCommand" && (
            <span className="text-muted-foreground"> · {t("snippets.steps.waitingCommand")}</span>
          )}
        </span>
        {!snippet?.question && stop}
      </div>
      {snippet?.question && <StepQuestion key={`${run.id}:${run.sent}`} question={snippet.question} stop={stop} onAnswered={onAnswered} />}
    </div>
  );
}

function StepQuestion({ question, stop, onAnswered }: {
  question: NonNullable<NonNullable<TimedSendRun["snippet"]>["question"]>;
  stop: ReactNode;
  onAnswered?(): void;
}) {
  const { t } = useTranslation();
  const [answer, setAnswer] = useState("");
  const takesAnswer = question.answer !== "none";
  return (
    <form className="grid min-w-0 gap-1.5 pr-1.5 pb-1" onSubmit={(event) => {
      event.preventDefault();
      question.reply(answer);
      onAnswered?.();
    }}>
      <label className="grid min-w-0 gap-1.5 text-sm">
        <span className="break-words">{question.text}</span>
        {takesAnswer && (
          <Input autoFocus type={question.answer === "secret" ? "password" : "text"} autoComplete="off" spellCheck={false}
            className="h-7 font-mono text-xs" value={answer} onChange={(event) => setAnswer(event.target.value)} />
        )}
      </label>
      <div className="flex justify-end gap-1.5">
        {stop}
        <Button type="submit" size="xs" autoFocus={!takesAnswer}>{t("snippets.steps.continue")}</Button>
      </div>
    </form>
  );
}
