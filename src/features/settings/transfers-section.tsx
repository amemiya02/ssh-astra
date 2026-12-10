import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  concurrencyChoices,
  conflictDefaults,
  defaultUploadExclude,
  parseExcludePatterns,
  speedLimitChoices,
  transferSetting,
  type ConflictDefault,
} from "@/features/transfers/transfer-settings";
import { formatSpeed } from "@/features/files/fileList";
import { useSetting } from "@/lib/storage";
import { CommitField } from "./CommitField";
import { ChoiceSettingRow, DirectorySettingRow, SettingRow, ToggleSettingRow } from "./SettingRow";
import { settingRows } from "./setting-rows";
import { withCurrentChoice } from "./settings-view";

export function TransfersSection() {
  const { t } = useTranslation();
  const [settings, setSettings] = useSetting(transferSetting);
  // A hand-edited value outside the choices still shows, as its own option.
  const choices = withCurrentChoice(concurrencyChoices, settings.concurrency);
  const limits = withCurrentChoice(speedLimitChoices, settings.speedLimit);
  const limit = settingRows.transferSpeedLimit;
  const conflicts = settingRows.transferConflictAnswer;
  const exclude = settingRows.uploadExclude;
  const excludeIsDefault = settings.uploadExclude.join("\n") === defaultUploadExclude.join("\n");
  return (
    <>
      <ChoiceSettingRow
        setting={settingRows.concurrency}
        value={String(settings.concurrency)}
        options={choices.map((n) => ({ value: String(n), label: String(n) }))}
        onChange={(value) => setSettings({ ...settings, concurrency: Number(value) })}
      />
      <SettingRow setting={limit}>
        <Select
          value={String(settings.speedLimit)}
          onValueChange={(value) => setSettings({ ...settings, speedLimit: Number(value) })}
        >
          <SelectTrigger aria-label={t(limit.title)} size="sm" className="w-44">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {limits.map((n) => (
              <SelectItem key={n} value={String(n)}>
                {n === 0 ? t("settings.transfers.speedLimit.off") : formatSpeed(n)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingRow>
      <ToggleSettingRow
        setting={settingRows.preventTransferSleep}
        value={settings.preventSleep}
        onChange={(preventSleep) => setSettings({ ...settings, preventSleep })}
      />
      <ToggleSettingRow
        setting={settingRows.packFolders}
        value={settings.packFolders}
        onChange={(packFolders) => setSettings({ ...settings, packFolders })}
      />
      <ToggleSettingRow
        setting={settingRows.keepTransferMetadata}
        value={settings.keepMetadata}
        onChange={(keepMetadata) => setSettings({ ...settings, keepMetadata })}
      />
      <ToggleSettingRow
        setting={settingRows.skipIdenticalTransfers}
        value={settings.skipIdentical}
        onChange={(skipIdentical) => setSettings({ ...settings, skipIdentical })}
      />
      <SettingRow setting={exclude}>
        <div className="flex min-w-0 max-w-80 flex-wrap items-center justify-end gap-2">
          <CommitField
            id="settings-transfers-upload-exclude"
            label={t(exclude.title)}
            value={settings.uploadExclude.join(", ")}
            placeholder={t("settings.transfers.uploadExclude.none")}
            onCommit={(raw) => setSettings({ ...settings, uploadExclude: parseExcludePatterns(raw) })}
            className="h-8 w-64 font-mono"
          />
          {!excludeIsDefault && (
            <Button variant="ghost" size="sm" onClick={() => setSettings({ ...settings, uploadExclude: [...defaultUploadExclude] })}>
              {t("settings.transfers.uploadExclude.reset")}
            </Button>
          )}
        </div>
      </SettingRow>
      <SettingRow setting={conflicts}>
        <Select
          value={settings.conflictAnswer}
          onValueChange={(value) => setSettings({ ...settings, conflictAnswer: value as ConflictDefault })}
        >
          <SelectTrigger aria-label={t(conflicts.title)} size="sm" className="w-44">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {conflictDefaults.map((answer) => (
              <SelectItem key={answer} value={answer}>
                {t(`settings.transfers.conflictAnswer.options.${answer}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingRow>
      <DirectorySettingRow
        setting={settingRows.inTerminalDownloadDirectory}
        value={settings.inTerminalDownloadDirectory}
        emptyLabel={t("settings.transfers.inTerminalDownloadDirectory.ask")}
        chooseLabel={t("settings.transfers.inTerminalDownloadDirectory.choose")}
        resetLabel={t("settings.transfers.inTerminalDownloadDirectory.reset")}
        failedMessage={(translate, message) => translate("settings.transfers.inTerminalDownloadDirectory.failed", { message })}
        onChange={(inTerminalDownloadDirectory) => setSettings({ ...settings, inTerminalDownloadDirectory })}
      />
    </>
  );
}
