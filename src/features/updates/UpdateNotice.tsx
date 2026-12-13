import { ArrowUpCircle, CircleAlert, LoaderCircle, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import { downloadPercent, updatesStore, useUpdates } from "./updatesStore";

/**
 * The status bar (and Focus mode pill) entry for reviewing an update or tracking its progress.
 * Up-to-date and check-failed answers are shown via toasts and inline in Settings → Updates.
 */
export function UpdateNotice() {
  const { t } = useTranslation();
  const status = useUpdates((s) => s.status);
  const { openReview, dismiss } = updatesStore.getState();

  if (status.type === "idle" || status.type === "upToDate" || status.type === "checkFailed") {
    return null;
  }

  if (status.type === "available") {
    const label = t("updates.statusAction", { version: status.version });
    return (
      <span
        role="status"
        data-update-notice="available"
        className="flex min-w-0 shrink-0 items-center gap-1 border-r border-[var(--border-subtle)] px-1.5 tabular-nums"
      >
        <button
          type="button"
          title={t("updates.availableHint", { version: status.version })}
          className="bg-primary text-primary-foreground hover:bg-primary/90 focus-visible:ring-ring/50 inline-flex h-[18px] min-w-0 items-center gap-1 rounded-sm px-2 text-xs font-medium transition-colors duration-100 outline-none focus-visible:ring-2"
          onClick={openReview}
        >
          <ArrowUpCircle aria-hidden className="size-3 shrink-0" />
          <span className="max-w-48 truncate">{label}</span>
        </button>
        <IconButton label={t("updates.dismiss")} tooltipSide="top" className="size-5" onClick={dismiss}>
          <X className="size-3" />
        </IconButton>
      </span>
    );
  }

  if (status.type === "installFailed") {
    const label = t("updates.statusRetry");
    return (
      <span
        role="status"
        data-update-notice="installFailed"
        className="flex min-w-0 shrink-0 items-center gap-1 border-r border-[var(--border-subtle)] px-1.5 tabular-nums"
      >
        <button
          type="button"
          title={t("updates.installFailed", { reason: status.reason })}
          className="bg-destructive text-destructive-foreground hover:bg-destructive/90 focus-visible:ring-destructive/40 inline-flex h-[18px] min-w-0 items-center gap-1 rounded-sm px-2 text-xs font-medium transition-colors duration-100 outline-none focus-visible:ring-2"
          onClick={openReview}
        >
          <CircleAlert aria-hidden className="size-3 shrink-0" />
          <span className="max-w-48 truncate">{label}</span>
        </button>
        <IconButton label={t("updates.dismiss")} tooltipSide="top" className="size-5" onClick={dismiss}>
          <X className="size-3" />
        </IconButton>
      </span>
    );
  }

  if (status.type === "downloading") {
    const percent = downloadPercent(status.downloaded, status.total);
    const text = percent !== null
      ? t("updates.downloadingPercent", { percent })
      : t("updates.downloading");
    return (
      <span
        role="status"
        data-update-notice="downloading"
        className="text-foreground flex min-w-0 shrink-0 items-center gap-1.5 border-r border-[var(--border-subtle)] px-2.5 font-medium tabular-nums"
      >
        <LoaderCircle aria-hidden className="text-primary size-3 shrink-0 motion-safe:animate-spin" />
        <span className="max-w-48 truncate" title={text}>{text}</span>
        {percent !== null && (
          <span aria-hidden className="bg-muted h-1 w-12 shrink-0 overflow-hidden rounded-full">
            <span className="bg-primary block h-full rounded-full transition-[width] duration-150" style={{ width: `${percent}%` }} />
          </span>
        )}
      </span>
    );
  }

  const text = status.type === "checking" ? t("updates.checking") : t("updates.restarting");
  return (
    <span
      role="status"
      data-update-notice={status.type}
      className="text-foreground flex min-w-0 shrink-0 items-center gap-1.5 border-r border-[var(--border-subtle)] px-2.5 tabular-nums"
    >
      <LoaderCircle aria-hidden className="text-primary size-3 shrink-0 motion-safe:animate-spin" />
      <span className="max-w-48 truncate" title={text}>{text}</span>
    </span>
  );
}
