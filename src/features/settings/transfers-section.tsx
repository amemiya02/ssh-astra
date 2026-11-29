import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/SegmentedControl";
import { showToast } from "@/features/toasts/toastStore";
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
import { readCommandError } from "@/lib/ipc/connect";
import { pickTerminalOutputDirectory } from "@/lib/ipc/terminal";
import { useSetting } from "@/lib/storage";
import { CommitField } from "./CommitField";
import { SettingRow } from "./SettingRow";
import { settingRows } from "./setting-rows";

export function TransfersSection() {
  const { t } = useTranslation();
  const [settings, setSettings] = useSetting(transferSetting);
  const label = t(settingRows.concurrency.title);
  // A hand-edited value outside the choices still shows, as its own option.
  const choices = concurrencyChoices.some((n) => n === settings.concurrency)
    ? [...concurrencyChoices]
    : [...concurrencyChoices, settings.concurrency].sort((a, b) => a - b);
  const limit = settingRows.transferSpeedLimit;
  // A hand-edited limit outside the choices still shows, as its own option.
  const limits: number[] = speedLimitChoices.some((n) => n === settings.speedLimit)
    ? [...speedLimitChoices]
    : [...speedLimitChoices, settings.speedLimit].sort((a, b) => a - b);
  const sleep = settingRows.preventTransferSleep;
  const pack = settingRows.packFolders;
  const keep = settingRows.keepTransferMetadata;
  const skip = settingRows.skipIdenticalTransfers;
  const conflicts = settingRows.transferConflictAnswer;
  const exclude = settingRows.uploadExclude;
  const excludeIsDefault = settings.uploadExclude.join("\n") === defaultUploadExclude.join("\n");
  const onOff = [
    { value: "on", label: t("settings.on") },
    { value: "off", label: t("settings.off") },
  ];
  const downloads = settingRows.inTerminalDownloadDirectory;
  const downloadFolder = settings.inTerminalDownloadDirectory;
  const chooseDownloadFolder = async () => {
    try {
      const folder = await pickTerminalOutputDirectory(t(downloads.title));
      if (folder !== null) setSettings({ ...settings, inTerminalDownloadDirectory: folder });
    } catch (error) {
      const { message } = readCommandError(error);
      showToast((translate) => translate("settings.transfers.inTerminalDownloadDirectory.failed", { message }), "error");
    }
  };
  return (
    <>
      <SettingRow setting={settingRows.concurrency}>
        <SegmentedControl
          label={label}
          value={String(settings.concurrency)}
          options={choices.map((n) => ({ value: String(n), label: String(n) }))}
          onChange={(value) => setSettings({ ...settings, concurrency: Number(value) })}
        />
      </SettingRow>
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
      <SettingRow setting={sleep}>
        <SegmentedControl
          label={t(sleep.title)}
          value={settings.preventSleep ? "on" : "off"}
          options={[
            { value: "on", label: t("settings.on") },
            { value: "off", label: t("settings.off") },
          ]}
          onChange={(value) => setSettings({ ...settings, preventSleep: value === "on" })}
        />
      </SettingRow>
      <SettingRow setting={pack}>
        <SegmentedControl
          label={t(pack.title)}
          value={settings.packFolders ? "on" : "off"}
          options={[
            { value: "on", label: t("settings.on") },
            { value: "off", label: t("settings.off") },
          ]}
          onChange={(value) => setSettings({ ...settings, packFolders: value === "on" })}
        />
      </SettingRow>
      <SettingRow setting={keep}>
        <SegmentedControl
          label={t(keep.title)}
          value={settings.keepMetadata ? "on" : "off"}
          options={onOff}
          onChange={(value) => setSettings({ ...settings, keepMetadata: value === "on" })}
        />
      </SettingRow>
      <SettingRow setting={skip}>
        <SegmentedControl
          label={t(skip.title)}
          value={settings.skipIdentical ? "on" : "off"}
          options={onOff}
          onChange={(value) => setSettings({ ...settings, skipIdentical: value === "on" })}
        />
      </SettingRow>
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
      <SettingRow setting={downloads}>
        <div className="flex min-w-0 max-w-72 flex-wrap items-center justify-end gap-2">
          <span className="text-muted-foreground w-full truncate text-right text-xs" title={downloadFolder ?? undefined}>
            {downloadFolder ?? t("settings.transfers.inTerminalDownloadDirectory.ask")}
          </span>
          <Button variant="outline" size="sm" onClick={() => void chooseDownloadFolder()}>
            {t("settings.transfers.inTerminalDownloadDirectory.choose")}
          </Button>
          {downloadFolder && (
            <Button variant="ghost" size="sm" onClick={() => setSettings({ ...settings, inTerminalDownloadDirectory: null })}>
              {t("settings.transfers.inTerminalDownloadDirectory.reset")}
            </Button>
          )}
        </div>
      </SettingRow>
    </>
  );
}
