import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { DisconnectImpact } from "@/lib/ipc/terminal";

/** Whether ending the Connection drops anything besides the Terminal that asks. */
export function disconnectDropsMore(impact: DisconnectImpact): boolean {
  return impact.otherTerminals > 0 || impact.forwards > 0 || impact.held;
}

/**
 * Asks before the health banner's Disconnect ends a Connection other things use: it names the
 * other Terminals, running Port forwards and Connect only that drop with it.
 */
export function DisconnectQuestion({ host, impact, onDisconnect, onCancel }: {
  host: string;
  impact: DisconnectImpact;
  onDisconnect(): void;
  onCancel(): void;
}) {
  const { t } = useTranslation();
  const cancel = useRef<HTMLButtonElement>(null);
  const drops = [
    impact.otherTerminals > 0 && t("connect.disconnect.terminals", { count: impact.otherTerminals }),
    impact.forwards > 0 && t("connect.disconnect.forwards", { count: impact.forwards }),
    impact.held && t("connect.disconnect.held"),
  ].filter((line): line is string => typeof line === "string");
  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent showCloseButton={false} onOpenAutoFocus={(event) => {
        event.preventDefault();
        cancel.current?.focus();
      }}>
        <DialogHeader>
          <DialogTitle>{t("connect.disconnect.title", { host })}</DialogTitle>
          <DialogDescription>{t("connect.disconnect.description")}</DialogDescription>
        </DialogHeader>
        <ul className="list-disc ps-5 text-sm">
          {drops.map((line) => <li key={line}>{line}</li>)}
          <li className="text-muted-foreground">{t("connect.disconnect.files")}</li>
        </ul>
        <DialogFooter>
          <Button ref={cancel} variant="outline" onClick={onCancel}>{t("connect.disconnect.cancel")}</Button>
          <Button variant="destructive" onClick={onDisconnect}>{t("connect.disconnect.confirm")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
