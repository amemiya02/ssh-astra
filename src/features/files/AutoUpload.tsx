import type { TFunction } from "i18next";
import { CircleAlert, FolderUp, LoaderCircle, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import type { StoreApi } from "zustand/vanilla";
import { IconButton } from "@/components/IconButton";
import { Button } from "@/components/ui/button";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import type { CommandError } from "@/lib/ipc/connect";
import { cn } from "@/lib/utils";
import type { FileBrowserState } from "./fileBrowserStore";
import { operationErrorText } from "./fileErrors";

/** Why auto-upload did not start, as the bar says it. */
function autoUploadErrorText(t: TFunction, error: CommandError): string {
  if (error.kind === "autoUploadElevated") return t("files.autoUpload.elevated");
  return t("files.autoUpload.startFailed", { message: operationErrorText(t, error) });
}

/**
 * The File panel's auto-upload under the file list: the two folders and the counts while it runs
 * (with Stop), why it stopped by itself (with Turn on again), or why it did not start.
 */
export function AutoUploadBar({ store, ready, error, onRestart, onDismissError }: {
  store: StoreApi<FileBrowserState>;
  /** The panel is open, so it can be turned on again. */
  ready: boolean;
  error: CommandError | null;
  onRestart(): void;
  onDismissError(): void;
}) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const autoUpload = useStore(store, (s) => s.autoUpload);
  if (!autoUpload && !error) return null;
  if (!autoUpload) {
    return (
      <section aria-label={t("files.autoUpload.title")} className="flex shrink-0 items-center gap-1.5 border-t px-3 py-1.5">
        <CircleAlert className="text-destructive size-3.5 shrink-0" aria-hidden />
        <p role="alert" className="text-destructive min-w-0 flex-1 text-xs">{autoUploadErrorText(t, error!)}</p>
        <IconButton label={t("files.autoUpload.dismiss")} onClick={onDismissError}><X /></IconButton>
      </section>
    );
  }
  const { localPath, remotePath } = autoUpload;
  const stopped = autoUpload.state === "stopped";
  const report = autoUpload.state === "starting" ? null : autoUpload.report;
  return (
    <section aria-label={t("files.autoUpload.title")} className="flex shrink-0 items-center gap-1.5 border-t px-3 py-1.5"
      title={t("files.autoUpload.rules")}>
      {autoUpload.state === "starting"
        ? <LoaderCircle className="text-muted-foreground size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden />
        : stopped
          ? <CircleAlert className="text-destructive size-3.5 shrink-0" aria-hidden />
          : <FolderUp className="text-primary size-3.5 shrink-0" aria-hidden />}
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs" title={`${localPath} → ${privacy.text(remotePath)}`}>
          {t("files.autoUpload.folders", { local: localPath, remote: privacy.text(remotePath) })}
        </p>
        <p role={stopped ? "alert" : "status"} className={cn("truncate text-xs", stopped || report?.failure ? "text-destructive" : "text-muted-foreground")}>
          {stopped
            ? t(`files.autoUpload.stopped.${autoUpload.reason}`)
            : report?.failure
              ? t("files.autoUpload.failure", { message: report.failure })
              : report
                ? t("files.autoUpload.counts", { uploaded: report.uploaded, renamed: report.renamed, skipped: report.skippedDeletes })
                : t("files.autoUpload.starting")}
        </p>
      </div>
      {stopped ? (
        <>
          <Button variant="outline" size="sm" disabled={!ready} onClick={onRestart}>{t("files.autoUpload.restart")}</Button>
          <IconButton label={t("files.autoUpload.dismiss")} onClick={() => store.getState().stopAutoUpload()}><X /></IconButton>
        </>
      ) : (
        <Button variant="outline" size="sm" onClick={() => store.getState().stopAutoUpload()}>{t("files.autoUpload.stop")}</Button>
      )}
    </section>
  );
}
