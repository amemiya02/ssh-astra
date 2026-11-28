import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { triggerSendApprovals } from "./trigger-send";

/**
 * Asks whether a send Trigger may type into a Host's Terminals, one question at a time (oldest
 * first). Closing it without an answer is "Don't send"; either answer holds until the Trigger is edited.
 */
export function TriggerSendDialog() {
  const { t } = useTranslation();
  const deny = useRef<HTMLButtonElement>(null);
  const question = useStore(triggerSendApprovals.store, (state) => state.questions[0]);
  if (!question || question.trigger.action.type !== "send") return null;
  const { trigger, target } = question;
  const { text, enter } = question.trigger.action;
  const answer = (allowed: boolean) => triggerSendApprovals.answer(question.id, allowed);
  const name = trigger.name || t("terminal.triggerSend.untitled");

  return (
    <Dialog key={question.id} open onOpenChange={(open) => !open && answer(false)}>
      <DialogContent showCloseButton={false} className="max-h-[calc(100vh-2rem)] overflow-y-auto" onOpenAutoFocus={(event) => {
        event.preventDefault();
        deny.current?.focus();
      }}>
        <DialogHeader>
          <DialogTitle>{t("terminal.triggerSend.title")}</DialogTitle>
          <DialogDescription>{t("terminal.triggerSend.body", { name, host: target.label })}</DialogDescription>
        </DialogHeader>
        <pre dir="ltr" className="bg-surface text-foreground max-h-[35vh] overflow-auto rounded-md border p-3 text-sm wrap-anywhere whitespace-break-spaces">
          <code>{text}</code>
        </pre>
        <p className="text-muted-foreground text-sm">
          {enter ? t("terminal.triggerSend.withEnter") : t("terminal.triggerSend.withoutEnter")}{" "}
          {t("terminal.triggerSend.remembered", { host: target.label })}
        </p>
        <DialogFooter>
          <Button ref={deny} variant="outline" onClick={() => answer(false)}>{t("terminal.triggerSend.deny")}</Button>
          <Button onClick={() => answer(true)}>{t("terminal.triggerSend.allow")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
