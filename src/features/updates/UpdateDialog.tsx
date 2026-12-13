import { isTauri } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { showToast } from "@/features/toasts/toastStore";
import { InterruptionList } from "@/features/workspace/InterruptionList";
import type { InterruptionCounts } from "@/features/workspace/interruption-counts";
import { countLiveConnections } from "@/lib/ipc/windows";
import { ReleaseNotes } from "./ReleaseNotes";
import { hasActionableUpdate, updatesStore, useUpdates } from "./updatesStore";

export function UpdateDialog({ version, notes, failure, interruptions, countingConnections, onInstall }: {
  version: string;
  notes?: string;
  failure?: string;
  interruptions: InterruptionCounts;
  countingConnections: boolean;
  onInstall(): void;
}) {
  const { t } = useTranslation();
  const later = useRef<HTMLButtonElement>(null);

  return (
    <DialogContent
      showCloseButton={false}
      className="max-h-[calc(100vh-2rem)] overflow-y-auto"
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        later.current?.focus();
      }}
    >
      <DialogHeader>
        <DialogTitle>{t("updates.available", { version })}</DialogTitle>
      </DialogHeader>
      {failure !== undefined && <p role="alert" className="text-destructive text-sm">{t("updates.installFailed", { reason: failure })}</p>}
      <ReleaseNotes notes={notes} />
      <DialogDescription asChild>
        <div>
          <p>{t("updates.interruptions")}</p>
          <InterruptionList {...interruptions} />
        </div>
      </DialogDescription>
      <DialogFooter>
        <DialogClose asChild>
          <Button ref={later} variant="outline">{t("updates.later")}</Button>
        </DialogClose>
        <Button disabled={countingConnections} onClick={onInstall}>{t("updates.install")}</Button>
      </DialogFooter>
    </DialogContent>
  );
}

/** Mounted while the update dialog is open so live cross-window Connection counts refresh on open. */
function UpdateReviewContent({ version, notes, failure, interruptions, onInstall }: {
  version: string;
  notes?: string;
  failure?: string;
  interruptions: InterruptionCounts;
  onInstall(): void;
}) {
  const [connectionsAtReview, setConnectionsAtReview] = useState<number>();
  const [counting, setCounting] = useState(() => isTauri());

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    void countLiveConnections()
      .then((count) => {
        if (active) setConnectionsAtReview(count);
      })
      .catch((error: unknown) => {
        console.warn("Could not count live Connections before updating", error);
      })
      .finally(() => {
        if (active) setCounting(false);
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <UpdateDialog
      version={version}
      notes={notes}
      failure={failure}
      interruptions={{ ...interruptions, connections: connectionsAtReview ?? interruptions.connections }}
      countingConnections={counting}
      onInstall={onInstall}
    />
  );
}

/**
 * Window-level host for `UpdateDialog` and update check/install result toasts. Mounted once in `App`
 * so Settings, the status bar, the floating banner, the command palette and manual checks share one dialog.
 */
export function UpdateDialogHost({ interruptions }: { interruptions: InterruptionCounts }) {
  const status = useUpdates((s) => s.status);
  const reviewOpen = useUpdates((s) => s.reviewOpen);
  const { closeReview, install } = updatesStore.getState();

  const lastStatus = useRef(status);
  useEffect(() => {
    const prev = lastStatus.current;
    if (prev === status) return;
    lastStatus.current = status;
    if (status.type === "upToDate") {
      showToast((translate) => translate("updates.upToDate"), "status");
    } else if (status.type === "checkFailed") {
      showToast((translate) => translate("updates.checkFailed", { reason: status.reason }), "error");
    } else if (status.type === "installFailed") {
      showToast((translate) => translate("updates.installFailed", { reason: status.reason }), "error");
    }
  }, [status]);

  const actionable = hasActionableUpdate(status) ? status : null;
  const open = reviewOpen && actionable !== null;

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) closeReview(); }}>
      {open && actionable && (
        <UpdateReviewContent
          version={actionable.version}
          notes={actionable.notes}
          failure={actionable.type === "installFailed" ? actionable.reason : undefined}
          interruptions={interruptions}
          onInstall={() => void install()}
        />
      )}
    </Dialog>
  );
}
