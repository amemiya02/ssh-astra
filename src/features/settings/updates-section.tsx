import { getVersion } from "@tauri-apps/api/app";
import { ArrowUpCircle, CircleAlert, CircleCheck, Download, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { ReleaseNotes } from "@/features/updates/ReleaseNotes";
import { updateSetting } from "@/features/updates/update-settings";
import { downloadPercent, updatesStore, useUpdates } from "@/features/updates/updatesStore";
import { useSetting } from "@/lib/storage";
import { SettingRow, ToggleSettingRow } from "./SettingRow";
import { settingRows } from "./setting-rows";
import { useSettingRowVisible } from "./settings-view";

/** The running version, once the app has said it. */
function useAppVersion(): string | null {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    getVersion().then(setVersion, () => setVersion(null));
  }, []);
  return version;
}

export function UpdatesSection() {
  const { t } = useTranslation();
  const [settings, setSettings] = useSetting(updateSetting);
  const status = useUpdates((s) => s.status);
  const { openReview } = updatesStore.getState();
  const version = useAppVersion();
  const showVersion = useSettingRowVisible(settingRows.version);
  const busy = status.type === "checking" || status.type === "downloading" || status.type === "restarting";

  return (
    <>
      <div>
        <SettingRow
          setting={settingRows.version}
          descriptionValues={version ? { version } : undefined}
          description={version ? undefined : null}
        >
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void updatesStore.getState().check("manual")}
          >
            {status.type === "checking" && <LoaderCircle aria-hidden className="size-3.5 motion-safe:animate-spin" />}
            {status.type === "checking" ? t("updates.checking") : t("updates.check")}
          </Button>
        </SettingRow>
        {showVersion && <UpdateStatusPanel currentVersion={version} status={status} onOpenReview={openReview} />}
      </div>
      <ToggleSettingRow
        setting={settingRows.checkOnStartup}
        value={settings.checkOnStartup}
        onChange={(checkOnStartup) => setSettings({ ...settings, checkOnStartup })}
      />
    </>
  );
}

function UpdateStatusPanel({ currentVersion, status, onOpenReview }: {
  currentVersion: string | null;
  status: ReturnType<typeof updatesStore.getState>["status"];
  onOpenReview(): void;
}) {
  const { t } = useTranslation();

  if (status.type === "idle" || status.type === "checking") return null;

  if (status.type === "available") {
    return (
      <div
        data-update-card="available"
        className="bg-background border-primary/40 mb-3 space-y-3 rounded-lg border p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              aria-hidden
              className="bg-primary text-primary-foreground flex size-7 shrink-0 items-center justify-center rounded-md"
            >
              <ArrowUpCircle className="size-4" />
            </span>
            <div className="min-w-0 space-y-0.5">
              <p className="font-semibold">{t("updates.available", { version: status.version })}</p>
              {currentVersion && (
                <p className="text-muted-foreground text-xs tabular-nums">
                  {t("updates.versionChange", { current: currentVersion, next: status.version })}
                </p>
              )}
            </div>
          </div>
          <Button size="sm" onClick={onOpenReview}>
            <Download aria-hidden className="size-3.5" />
            {t("updates.installAction")}
          </Button>
        </div>
        {status.notes?.trim() && (
          <ReleaseNotes notes={status.notes} contentClassName="bg-surface max-h-48" />
        )}
      </div>
    );
  }

  if (status.type === "downloading") {
    const percent = downloadPercent(status.downloaded, status.total);
    return (
      <div
        role="status"
        data-update-card="downloading"
        className="bg-background border-primary/35 mb-3 space-y-2.5 rounded-lg border p-4"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-2 font-medium">
            <LoaderCircle aria-hidden className="text-primary size-4 shrink-0 motion-safe:animate-spin" />
            <span className="truncate">{t("updates.downloadingVersion", { version: status.version })}</span>
          </span>
          {percent !== null && (
            <span className="text-muted-foreground shrink-0 text-xs font-medium tabular-nums">{percent}%</span>
          )}
        </div>
        <div
          role="progressbar"
          aria-label={t("updates.downloadingVersion", { version: status.version })}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent ?? undefined}
          className="bg-muted h-1.5 w-full overflow-hidden rounded-full"
        >
          <div
            className={percent !== null
              ? "bg-primary h-full rounded-full transition-[width] duration-150"
              : "bg-primary h-full w-1/3 rounded-full motion-safe:animate-pulse"}
            style={percent !== null ? { width: `${percent}%` } : undefined}
          />
        </div>
      </div>
    );
  }

  if (status.type === "restarting") {
    return (
      <div
        role="status"
        data-update-card="restarting"
        className="bg-background border-primary/35 mb-3 flex items-center gap-2.5 rounded-lg border p-4"
      >
        <LoaderCircle aria-hidden className="text-primary size-4 shrink-0 motion-safe:animate-spin" />
        <span className="font-medium">{t("updates.restarting")}</span>
      </div>
    );
  }

  if (status.type === "installFailed") {
    return (
      <div
        data-update-card="installFailed"
        className="border-destructive/30 bg-destructive/8 dark:bg-destructive/12 mb-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3.5"
      >
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <CircleAlert aria-hidden className="text-destructive mt-0.5 size-4 shrink-0" />
          <div className="min-w-0 space-y-0.5">
            <p className="font-medium">{t("updates.available", { version: status.version })}</p>
            <p role="alert" className="text-destructive text-xs wrap-anywhere">
              {t("updates.installFailed", { reason: status.reason })}
            </p>
          </div>
        </div>
        <Button size="sm" onClick={onOpenReview}>
          {t("updates.retry")}
        </Button>
      </div>
    );
  }

  if (status.type === "upToDate") {
    return (
      <div
        role="status"
        data-update-card="upToDate"
        className="bg-muted/60 mb-3 flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-xs"
      >
        <CircleCheck aria-hidden className="text-success size-3.5 shrink-0" />
        <span>{t("updates.upToDate")}</span>
      </div>
    );
  }

  return (
    <div
      data-update-card="checkFailed"
      className="border-destructive/30 bg-destructive/8 dark:bg-destructive/12 mb-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <CircleAlert aria-hidden className="text-destructive mt-0.5 size-4 shrink-0" />
        <p role="alert" className="text-destructive min-w-0 text-xs wrap-anywhere">
          {t("updates.checkFailed", { reason: status.reason })}
        </p>
      </div>
      <Button variant="outline" size="xs" onClick={() => void updatesStore.getState().check("manual")}>
        {t("updates.retryCheck")}
      </Button>
    </div>
  );
}
