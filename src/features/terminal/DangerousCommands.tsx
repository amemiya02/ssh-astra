import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import type { DangerousCommand } from "./dangerous-commands";

/** The lines of `text` that hold a dangerous command, with the part that matched marked. */
export function DangerousCommandList({ text, dangers, className }: {
  text: string;
  dangers: readonly DangerousCommand[];
  className?: string;
}) {
  const { t } = useTranslation();
  const textLines = text.split(/\r\n|\r|\n/);
  return (
    <ul className={cn("bg-surface grid gap-1.5 overflow-auto rounded-md border p-3 text-sm", className)}>
      {dangers.map((danger) => {
        const lineText = textLines[danger.line - 1] ?? "";
        const from = danger.column - 1;
        return (
          <li key={`${danger.line}:${danger.column}`} className="grid gap-0.5">
            <span className="text-muted-foreground text-xs">{t("terminal.dangerous.line", { line: danger.line })}</span>
            <code dir="ltr" className="font-mono text-xs wrap-anywhere whitespace-pre-wrap">
              {lineText.slice(0, from)}
              <mark className="bg-destructive/15 text-foreground rounded px-0.5 font-semibold">{danger.text}</mark>
              {lineText.slice(from + danger.text.length)}
            </code>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The question before the app types a text with dangerous commands (`dangersToConfirm`), placed
 * inside a `DialogContent`. Back is focused, so Enter never sends.
 */
export function DangerousCommandsQuestion({ text, dangers, recipients, recipientsAre = "terminals", onBack, onSend }: {
  text: string;
  dangers: readonly DangerousCommand[];
  /** How many Terminals (or Hosts) the text goes to; more than one says why the question cannot be turned off. */
  recipients: number;
  recipientsAre?: "terminals" | "hosts";
  onBack(): void;
  onSend(): void;
}) {
  const { t } = useTranslation();
  return (
    <div className="grid gap-4">
      <DialogHeader>
        <DialogTitle>{t("terminal.dangerous.title")}</DialogTitle>
        <DialogDescription>{t("terminal.dangerous.body", { count: dangers.length })}</DialogDescription>
      </DialogHeader>
      <DangerousCommandList text={text} dangers={dangers} className="max-h-[35vh]" />
      {recipients > 1 && <p className="text-muted-foreground text-xs">{t(recipientsAre === "hosts" ? "terminal.dangerous.recipientsHosts" : "terminal.dangerous.recipients", { count: recipients })}</p>}
      <DialogFooter>
        <Button autoFocus variant="outline" size="sm" onClick={onBack}>{t("terminal.dangerous.back")}</Button>
        <Button variant="destructive" size="sm" onClick={onSend}>{t("terminal.dangerous.sendAnyway")}</Button>
      </DialogFooter>
    </div>
  );
}
