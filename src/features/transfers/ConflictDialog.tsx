import { useState } from "react";
import { Pause } from "lucide-react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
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
import { ElevatedNote } from "@/features/files/elevated";
import { formatSize } from "@/features/files/fileList";
import { privacyModeSetting, workspaceHostName } from "@/features/workspace/privacy-mode";
import { useSetting } from "@/lib/storage";
import type { ConflictAction, ConflictSide } from "@/lib/ipc/transfers";
import { firstConflict, transfersStore, useTransfers } from "./transfersStore";

/**
 * Asks what to do with a file that already exists at a transfer's destination, one question
 * at a time (oldest first), showing the size and time of both files. The answer can hold for
 * the rest of the transfer's batch. Closing it without an answer skips the file.
 */
export function ConflictDialog() {
  const { t, i18n } = useTranslation();
  const [privacyMode] = useSetting(privacyModeSetting);
  const [forAll, setForAll] = useState(false);
  const conflict = useTransfers((s) => firstConflict(s.transfers));
  const state = conflict?.state.type === "conflict" ? conflict.state : null;
  // As root (Elevated file access) every overwrite is answered on its own; Skip and Keep both may hold.
  const elevated = conflict?.targetHost?.elevatedFs !== undefined;
  const overwrites = (action: ConflictAction) => action === "overwrite" || action === "overwriteIfNewer";
  const answer = (action: ConflictAction) => {
    if (!conflict) return;
    const all = forAll && !(elevated && overwrites(action));
    void transfersStore.getState().answer(conflict.id, all ? `${action}All` : action);
    setForAll(false);
  };
  const dates = new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium", timeStyle: "short" });
  const newer =
    state?.source.modified != null && state.destination.modified != null
      ? Math.sign(state.source.modified - state.destination.modified)
      : 0;
  const side = (label: string, file: ConflictSide, isNewer: boolean) => (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="tabular-nums">{formatSize(file.size)}</dd>
      <dd className="text-muted-foreground text-xs tabular-nums">
        {file.modified === null ? t("transfers.conflict.unknownTime") : dates.format(file.modified * 1000)}
        {isNewer && <span className="text-foreground ml-1.5 font-medium">{t("transfers.conflict.newer")}</span>}
      </dd>
    </div>
  );

  return (
    <Dialog open={state !== null} onOpenChange={(open) => !open && answer("skip")}>
      {state !== null && (
        <DialogContent showCloseButton={false} className="max-w-[calc(100%-2rem)] p-5 sm:max-w-130">
          <DialogHeader>
            <div className="flex items-center justify-between gap-2">
              <DialogTitle>{t("transfers.conflict.title")}</DialogTitle>
              <IconButton
                label={t("transfers.pause")}
                className="size-6"
                onClick={() => conflict && void transfersStore.getState().pause(conflict.id)}
              >
                <Pause />
              </IconButton>
            </div>
            <DialogDescription>{t("transfers.conflict.body")}</DialogDescription>
          </DialogHeader>
          <p className="bg-muted rounded-lg border px-3.5 py-3 font-mono text-xs break-all">
            {conflict?.targetHost && (
              <span className="mb-0.5 block font-sans font-medium">
                {workspaceHostName(conflict.targetHost, privacyMode)}
              </span>
            )}
            {state.path}
          </p>
          <dl className="grid grid-cols-2 gap-3 text-sm">
            {side(t("transfers.conflict.incoming"), state.source, newer > 0)}
            {side(t("transfers.conflict.existing"), state.destination, newer < 0)}
          </dl>
          {elevated && conflict?.targetHost && (
            <ElevatedNote host={workspaceHostName(conflict.targetHost, privacyMode)} />
          )}
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={forAll} onCheckedChange={(checked) => setForAll(checked === true)} />
            <span>{t(elevated ? "transfers.conflict.forAllElevated" : "transfers.conflict.forAll")}</span>
          </label>
          <DialogFooter className="flex-wrap sm:justify-end">
            <Button type="button" variant="outline" size="sm" onClick={() => answer("skip")}>
              {t("transfers.conflict.skip")}
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => answer("keepBoth")}>
              {t("transfers.conflict.keepBoth")}
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => answer("overwriteIfNewer")}>
              {t("transfers.conflict.overwriteIfNewer")}
            </Button>
            <Button type="button" size="sm" autoFocus onClick={() => answer("overwrite")}>
              {t("transfers.conflict.overwrite")}
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}
