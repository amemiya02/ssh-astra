import { isTauri } from "@tauri-apps/api/core";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { quitSshAstra } from "@/features/workspace/quit";
import { onQueueQuit } from "@/lib/ipc/transfers";
import { countOpenTerminals } from "@/lib/ipc/windows";

/** Seconds the app waits, cancellably, before quitting after the transfer queue. */
export const queueQuitSeconds = 10;

/** What the dialog needs from the app; a fake in tests. */
export interface QueueQuitApi {
  onQueueQuit(handler: () => void): Promise<() => void>;
  countOpenTerminals(): Promise<number>;
  quit(): Promise<void>;
}

const appApi: QueueQuitApi = { onQueueQuit, countOpenTerminals, quit: quitSshAstra };

type Ask =
  /** Nothing else runs: quit when the countdown ends. */
  | { type: "countdown"; seconds: number }
  /** Terminals or Port forwards run: quit only when the user says so. */
  | { type: "confirm"; terminals: number; forwards: number };

/**
 * Shown in the Window the app brings forward when the transfer queue finished with Quit set
 * (`AfterQueueMenu`): a cancellable countdown, or a question while Terminals or Port forwards
 * (in any Window) would stop.
 */
export function QueueQuitDialog({ forwards, api = appApi }: { forwards: number; api?: QueueQuitApi }) {
  const { t } = useTranslation();
  const [ask, setAsk] = useState<Ask | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);

  const quit = () => {
    setAsk(null);
    void api.quit().catch((error: unknown) => console.warn("Could not quit SSH Astra", error));
  };

  const queueFinished = useEffectEvent(async () => {
    const terminals = await api.countOpenTerminals().catch((error: unknown) => {
      console.warn("Could not count open Terminals before quitting", error);
      return 1;
    });
    setAsk(terminals || forwards
      ? { type: "confirm", terminals, forwards }
      : { type: "countdown", seconds: queueQuitSeconds });
  });

  useEffect(() => {
    if (api === appApi && !isTauri()) return;
    const subscription = api.onQueueQuit(() => void queueFinished());
    return () => void subscription.then((unlisten) => unlisten(), () => undefined);
  }, [api]);

  const counting = ask?.type === "countdown";
  const quitFromTimer = useEffectEvent(quit);
  useEffect(() => {
    if (!counting) return;
    let left = queueQuitSeconds;
    const timer = window.setInterval(() => {
      left -= 1;
      if (left > 0) setAsk({ type: "countdown", seconds: left });
      else quitFromTimer();
    }, 1000);
    return () => window.clearInterval(timer);
  }, [counting]);

  return (
    <Dialog open={ask !== null} onOpenChange={(open) => { if (!open) setAsk(null); }}>
      <DialogContent showCloseButton={false} className="sm:max-w-100" onOpenAutoFocus={(event) => {
        event.preventDefault();
        cancel.current?.focus();
      }}>
        <DialogHeader>
          <DialogTitle>{t("transfers.queueQuit.title")}</DialogTitle>
          <DialogDescription asChild>
            {ask?.type === "confirm" ? (
              <div>
                <p>{t("transfers.queueQuit.stillRunning")}</p>
                <ul className="mt-1 list-disc pl-4 tabular-nums">
                  <li>{t("transfers.queueQuit.terminals", { count: ask.terminals })}</li>
                  <li>{t("status.forwardsCount", { count: ask.forwards })}</li>
                </ul>
              </div>
            ) : (
              <p className="tabular-nums" aria-live="polite">
                {t("transfers.queueQuit.countdown", { count: ask?.seconds ?? queueQuitSeconds })}
              </p>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button ref={cancel} variant="outline" onClick={() => setAsk(null)}>{t("transfers.queueQuit.cancel")}</Button>
          <Button variant="destructive" onClick={quit}>
            {ask?.type === "confirm" ? t("transfers.queueQuit.quit") : t("transfers.queueQuit.quitNow")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
