import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DangerousCommandList } from "./DangerousCommands";
import { findDangerousCommands } from "./dangerous-commands";

/**
 * Asks before Run again types a command line Shell integration could not vouch for
 * (`CommandMark.trusted` is false): output can draw any marker, so the line may never have been
 * typed in this shell. Cancel is focused, so Enter never runs it; closing the dialog cancels.
 */
export function RerunQuestionDialog({ commandLine, onCloseAutoFocus, onAnswer }: {
  /** The command line to run again, or `undefined` when nothing is asked. */
  commandLine: string | undefined;
  onCloseAutoFocus?(event: Event): void;
  onAnswer(run: boolean): void;
}) {
  const { t } = useTranslation();
  const dangers = commandLine === undefined ? [] : findDangerousCommands(commandLine);
  return (
    <Dialog open={commandLine !== undefined} onOpenChange={(open) => !open && onAnswer(false)}>
      {commandLine !== undefined && (
        <DialogContent onCloseAutoFocus={onCloseAutoFocus} showCloseButton={false} className="max-w-[calc(100%-2rem)] p-5 sm:max-w-110">
          <DialogHeader>
            <DialogTitle>{t("terminal.commandMark.rerunQuestion.title")}</DialogTitle>
            <DialogDescription>{t("terminal.commandMark.rerunQuestion.description")}</DialogDescription>
          </DialogHeader>
          {dangers.length > 0
            ? <DangerousCommandList text={commandLine} dangers={dangers} className="max-h-[35vh]" />
            : (
              <code dir="ltr" className="bg-surface max-h-[35vh] overflow-auto rounded-md border p-3 font-mono text-xs wrap-anywhere whitespace-pre-wrap">
                {commandLine}
              </code>
            )}
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" autoFocus onClick={() => onAnswer(false)}>
              {t("terminal.commandMark.rerunQuestion.cancel")}
            </Button>
            <Button type="button" variant={dangers.length > 0 ? "destructive" : "default"} size="sm" onClick={() => onAnswer(true)}>
              {t("terminal.commandMark.rerunQuestion.run")}
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}
