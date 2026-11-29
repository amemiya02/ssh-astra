import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Button } from "@/components/ui/button";
import { backupFlow } from "@/features/backup/backup-flow";
import { SettingRow } from "./SettingRow";
import { SyncSettings } from "./sync-section";
import { settingRows } from "./setting-rows";

/** Settings → Backup & sync: export everything to an encrypted file or restore one, and the Sync target. */
export function BackupSection() {
  const { t } = useTranslation();
  const busy = useStore(backupFlow, (state) => state.step.type !== "idle");
  return (
    <>
      <SettingRow setting={settingRows.backupExport}>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => backupFlow.getState().startExport()}>
          {t("backup.export.action")}
        </Button>
      </SettingRow>
      <SettingRow setting={settingRows.backupRestore}>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void backupFlow.getState().startRestore()}>
          {t("backup.restore.action")}
        </Button>
      </SettingRow>
      <SyncSettings />
    </>
  );
}
