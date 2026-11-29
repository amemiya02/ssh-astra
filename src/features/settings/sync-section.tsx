import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import i18n from "@/i18n";
import { syncFailureKey, syncStore, useSync } from "@/features/sync/sync-store";
import { disableSync, resolveSyncConflict, syncNow, type SyncConflict, type SyncStatus } from "@/lib/ipc/sync";
import { SettingRow } from "./SettingRow";
import { settingRows } from "./setting-rows";

function formatTime(at: number) {
  return new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium", timeStyle: "short" }).format(new Date(at));
}

/** One sentence on where sync stands. */
function syncStatusText(status: SyncStatus, t: typeof i18n.t): string {
  const { phase } = status;
  switch (phase.type) {
    case "off": return t("sync.status.off");
    case "idle": return t("sync.status.idle");
    case "syncing": return t("sync.status.syncing");
    case "conflicts": return t("sync.status.conflicts", { count: phase.count });
    case "locked": return t("sync.status.locked");
    case "needsUpdate": return t("sync.status.needsUpdate");
    case "failed": return t("sync.status.failed", { reason: t(syncFailureKey(phase.kind, status.target?.kind)) });
  }
}

function ConflictRow({ conflict }: { conflict: SyncConflict }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const keep = (side: "local" | "remote") => {
    setBusy(true);
    void resolveSyncConflict(conflict.kind, conflict.id, side).finally(() => setBusy(false));
  };
  const there = conflict.remoteAt !== null
    ? t("sync.conflict.changedThere", { device: conflict.remoteBy ?? "", date: formatTime(conflict.remoteAt) })
    : t("sync.conflict.deletedThere");
  const here = conflict.localAt !== null ? t("sync.conflict.changedHere") : t("sync.conflict.deletedHere");
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2">
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm">
          <span className="text-muted-foreground">{t(`backup.kinds.${conflict.kind as "host"}`)}</span> {conflict.name}
        </p>
        <p className="text-muted-foreground text-xs">{here} · {there}</p>
      </div>
      <div className="flex shrink-0 gap-2">
        <Button variant="outline" size="sm" disabled={busy} onClick={() => keep("local")}>{t("sync.conflict.keepLocal")}</Button>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => keep("remote")}>{t("sync.conflict.keepRemote")}</Button>
      </div>
    </li>
  );
}

/** Settings → Backup & sync: the Sync target, its status, "Sync now" and open conflicts. */
export function SyncSettings() {
  const { t } = useTranslation();
  const status = useSync((state) => state.status);
  const settingUp = useSync((state) => state.setup.type !== "idle");
  if (!status) return null;
  const on = status.phase.type !== "off";
  const target = status.target && on ? status.target : null;
  const failed = status.phase.type === "failed" ? status.phase.kind : null;
  const needsPassphrase = status.phase.type === "locked" || failed === "wrongPassphrase";
  const needsPassword = target?.kind === "webdav" && failed === "unauthorized";
  const last = status.lastSync !== null ? t("sync.lastSync", { date: formatTime(status.lastSync) }) : t("sync.never");
  return (
    <>
      <SettingRow setting={settingRows.syncTarget}
        description={!target ? t("settings.sync.target.description")
          : target.kind === "folder" ? t("sync.target.folder", { path: target.path })
            : target.kind === "webdav" ? t("sync.target.webdav", { url: target.url })
              : t("sync.target.git", { url: target.url, branch: target.branch })}>
        {on
          ? <Button variant="outline" size="sm" onClick={() => void disableSync()}>{t("sync.turnOff")}</Button>
          : (
            <Button variant="outline" size="sm" disabled={settingUp} onClick={() => syncStore.getState().startSetup()}>
              {t("sync.setup.action")}
            </Button>
          )}
      </SettingRow>
      {on && (
        <SettingRow setting={settingRows.syncNow} description={`${syncStatusText(status, t)} ${last}`}>
          <div className="flex gap-2">
            {needsPassword && (
              <Button variant="outline" size="sm" onClick={() => syncStore.getState().startPassword()}>
                {t("sync.password.action")}
              </Button>
            )}
            {needsPassphrase && (
              <Button variant="outline" size="sm" onClick={() => syncStore.getState().startUnlock()}>
                {t("sync.unlock.action")}
              </Button>
            )}
            <Button variant="outline" size="sm" disabled={status.phase.type === "syncing"} onClick={() => void syncNow()}>
              {t("sync.now")}
            </Button>
          </div>
        </SettingRow>
      )}
      {on && status.conflicts.length > 0 && (
        <section aria-label={t("sync.conflict.title")} className="py-2">
          <p className="font-medium">{t("sync.conflict.title")}</p>
          <p className="text-muted-foreground text-xs">{t("sync.conflict.description")}</p>
          <ul className="divide-border divide-y">
            {status.conflicts.map((conflict) => <ConflictRow key={`${conflict.kind}:${conflict.id}`} conflict={conflict} />)}
          </ul>
        </section>
      )}
    </>
  );
}
