import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";

interface DownloadAcceptDialogProps {
  /** The question asked (`acceptDownload`), or `null` when none is open. */
  requestId: number | null;
  hostName: string;
  /** A saved Host can keep the answer; a temporary one is always asked. */
  canRemember: boolean;
  onCloseAutoFocus?(event: Event): void;
  /** Closing the dialog declines without keeping the answer. */
  onAnswer(accept: boolean, remember: boolean): void;
}

/**
 * Asks whether to take the files a program on the Host offers through the Terminal (`tsz`). Nothing is
 * written before it is accepted: a trigger line can come from a file shown with `cat` as well.
 */
export function DownloadAcceptDialog({ requestId, hostName, canRemember, onCloseAutoFocus, onAnswer }: DownloadAcceptDialogProps) {
  const { t } = useTranslation();
  const [remember, setRemember] = useState({ requestId, checked: false });
  if (remember.requestId !== requestId) setRemember({ requestId, checked: false });
  const keep = canRemember && remember.checked;
  return (
    <Dialog open={requestId !== null} onOpenChange={(open) => !open && onAnswer(false, false)}>
      {requestId !== null && (
        <DialogContent onCloseAutoFocus={onCloseAutoFocus} showCloseButton={false} className="max-w-[calc(100%-2rem)] p-5 sm:max-w-110">
          <DialogHeader>
            <DialogTitle>{t("terminal.inTerminalTransfer.acceptTitle", { host: hostName })}</DialogTitle>
            <DialogDescription>{t("terminal.inTerminalTransfer.acceptDescription", { host: hostName })}</DialogDescription>
          </DialogHeader>
          {canRemember && (
            <div className="flex items-start gap-2">
              <Checkbox
                id="download-accept-remember"
                checked={remember.checked}
                aria-describedby="download-accept-remember-hint"
                onCheckedChange={(checked) => setRemember({ requestId, checked: checked === true })}
              />
              <div className="grid gap-1.5">
                <Label htmlFor="download-accept-remember" className="text-xs">{t("terminal.inTerminalTransfer.remember")}</Label>
                <p id="download-accept-remember-hint" className="text-muted-foreground text-xs">
                  {t("terminal.inTerminalTransfer.rememberHint")}
                </p>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" autoFocus onClick={() => onAnswer(false, keep)}>
              {t("terminal.inTerminalTransfer.declineButton")}
            </Button>
            <Button type="button" size="sm" onClick={() => onAnswer(true, keep)}>
              {t("terminal.inTerminalTransfer.acceptButton")}
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}
