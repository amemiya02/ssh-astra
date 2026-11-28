import { ScrollText } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { copyTextWithToast } from "@/features/toasts/copyFeedback";

/**
 * Opens the Connection's details (`formatConnectionDetails`) to read and copy. `details`
 * is called only while they are shown, so they follow the steps still coming in.
 */
export function ConnectionDetailsButton({ details }: { details(): string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const text = open ? details() : "";
  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
        <ScrollText />{t("connect.details.open")}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t("connect.details.title")}</DialogTitle>
            <DialogDescription>{t("connect.details.description")}</DialogDescription>
          </DialogHeader>
          <pre className="bg-muted max-h-80 overflow-auto rounded-md border px-3 py-2 font-mono text-xs break-words whitespace-pre-wrap select-text">
            {text}
          </pre>
          <DialogFooter>
            <Button onClick={() => void copyTextWithToast(text).catch(() => undefined)}>{t("connect.details.copy")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
