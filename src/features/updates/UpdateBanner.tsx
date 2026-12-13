import { ArrowUpCircle, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import { Button } from "@/components/ui/button";
import { updatesStore, useUpdates } from "./updatesStore";

/**
 * Non-blocking floating card shown in the bottom-right toast stack when an automatic check
 * finds a newer version. Hiding it keeps the update available in the status bar and Settings.
 */
export function UpdateBanner() {
  const { t } = useTranslation();
  const status = useUpdates((s) => s.status);
  const bannerOpen = useUpdates((s) => s.bannerOpen);
  const { openReview, dismissBanner } = updatesStore.getState();

  if (!bannerOpen || status.type !== "available") return null;

  const title = t("updates.available", { version: status.version });
  return (
    <section
      role="region"
      aria-label={title}
      data-update-banner
      className="bg-popover text-popover-foreground border-primary/35 shadow-overlay toast-enter pointer-events-auto flex shrink-0 items-start gap-2.5 rounded-xl border p-3"
    >
      <span
        aria-hidden
        className="bg-selected text-primary mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md"
      >
        <ArrowUpCircle className="size-3.5" />
      </span>
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="space-y-0.5">
          <p className="font-medium leading-5">{title}</p>
          <p className="text-muted-foreground text-xs">{t("updates.bannerDescription")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <Button size="xs" onClick={openReview}>
            {t("updates.reviewAction")}
          </Button>
          <Button variant="ghost" size="xs" onClick={dismissBanner}>
            {t("updates.later")}
          </Button>
        </div>
      </div>
      <IconButton
        label={t("updates.dismissBanner")}
        tooltipSide="left"
        onClick={dismissBanner}
      >
        <X />
      </IconButton>
    </section>
  );
}
