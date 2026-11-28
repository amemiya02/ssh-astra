import { Timer } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { ContextMenuItem } from "@/components/ui/context-menu";
import type { Broadcast } from "@/features/workspace/broadcast";
import { requestTimedSend, useTakesInput, useTimedSendRun } from "./timed-send-runs";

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

/** Over a Terminal a timed send types into: how far it got, and Stop. */
export function TimedSendProgress({ paneId }: { paneId: string | undefined }) {
  const { t } = useTranslation();
  const run = useTimedSendRun(paneId);
  if (!run) return null;
  return (
    <div role="status" className="bg-popover text-popover-foreground shadow-overlay absolute top-2 left-3 z-10 flex max-w-[calc(100%-1.5rem)] items-center gap-2 rounded-lg border py-1 pr-1 pl-2.5 text-xs tabular-nums">
      <Timer aria-hidden className="text-primary size-3.5 shrink-0" />
      <span className="truncate">{t("terminal.timedSend.progress", { sent: run.sent, total: run.total })}</span>
      <Button variant="outline" size="xs" onMouseDown={(event) => event.preventDefault()} onClick={run.cancel}>
        {t("terminal.timedSend.stop")}
      </Button>
    </div>
  );
}
