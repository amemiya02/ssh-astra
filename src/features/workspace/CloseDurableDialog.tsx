import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/**
 * Closing panes that show Durable Terminals: keep them running on their Hosts (the default, to
 * attach again later from the Host menu) or end them. `busy` counts the other busy Terminals the
 * close ends either way.
 */
export function CloseDurableDialog({ count, busy, onCancel, onKeep, onEnd }: {
  count: number;
  busy: number;
  onCancel(): void;
  onKeep(): void;
  onEnd(): void;
}) {
  const { t } = useTranslation();
  const keep = useRef<HTMLButtonElement>(null);

  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent showCloseButton={false} className="sm:max-w-110" onOpenAutoFocus={(event) => {
        event.preventDefault();
        keep.current?.focus();
      }}>
        <DialogHeader>
          <DialogTitle>{t("tabs.closeDurable.title", { count })}</DialogTitle>
          <DialogDescription>{t("tabs.closeDurable.description", { count })}</DialogDescription>
        </DialogHeader>
        {busy > 0 && <p className="text-muted-foreground text-sm">{t("tabs.closeDurable.busy", { count: busy })}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>{t("tabs.cancel")}</Button>
          <Button variant="destructive" onClick={onEnd}>{t("tabs.closeDurable.end")}</Button>
          <Button ref={keep} onClick={onKeep}>{t("tabs.closeDurable.keep")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
