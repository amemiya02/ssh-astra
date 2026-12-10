import { isTauri } from "@tauri-apps/api/core";
import { useContext } from "react";
import { useTranslation } from "react-i18next";
import { restoreTabsOptions, tabOrientations, workspaceSetting } from "@/features/workspace/workspace-prefs";
import { clearScreenSnapshots } from "@/lib/ipc/screens";
import { useSetting } from "@/lib/storage";
import { LoginLaunchSetting } from "./login-launch-setting";
import { ChoiceSettingRow, SettingRow, ToggleSettingRow } from "./SettingRow";
import { settingRows } from "./setting-rows";
import { SettingsViewContext } from "./settings-view";

export function WorkspaceSection() {
  const { t } = useTranslation();
  const [prefs, setPrefs] = useSetting(workspaceSetting);
  const searching = useContext(SettingsViewContext)?.searching ?? false;

  return (
    <>
      <ChoiceSettingRow
        setting={settingRows.tabOrientation}
        value={prefs.tabOrientation}
        options={tabOrientations.map((value) => ({ value, label: t(`settings.tabOrientation.options.${value}`) }))}
        onChange={(tabOrientation) => setPrefs({ ...prefs, tabOrientation })}
      />
      {prefs.tabOrientation === "vertical" && (
        <ToggleSettingRow
          setting={settingRows.groupTabsByHost}
          value={prefs.groupTabsByHost}
          onChange={(groupTabsByHost) => setPrefs({ ...prefs, groupTabsByHost })}
        />
      )}
      {prefs.tabOrientation === "horizontal" && searching && (
        <SettingRow setting={settingRows.groupTabsByHost} description={t("settings.groupTabsRequiresVertical")} />
      )}
      <ChoiceSettingRow
        setting={settingRows.restoreTabs}
        value={prefs.restoreTabs}
        options={restoreTabsOptions.map((value) => ({ value, label: t(`settings.restoreTabs.options.${value}`) }))}
        onChange={(restoreTabs) => setPrefs({ ...prefs, restoreTabs })}
      />
      {isTauri() && prefs.restoreTabs !== "none" && (
        <ToggleSettingRow
          setting={settingRows.restoreScreens}
          value={prefs.restoreScreens}
          onChange={(restoreScreens) => {
            setPrefs({ ...prefs, restoreScreens });
            // Off: nothing of the screens stays on disk.
            if (!restoreScreens) void clearScreenSnapshots().catch(() => undefined);
          }}
        />
      )}
      <ToggleSettingRow
        setting={settingRows.confirmClose}
        value={prefs.confirmClose}
        onChange={(confirmClose) => setPrefs({ ...prefs, confirmClose })}
      />
      <ToggleSettingRow
        setting={settingRows.confirmQuit}
        value={prefs.confirmQuit}
        onChange={(confirmQuit) => setPrefs({ ...prefs, confirmQuit })}
      />
      {isTauri() && (
        <ToggleSettingRow
          setting={settingRows.closeToTray}
          value={prefs.closeToTray}
          onChange={(closeToTray) => setPrefs({ ...prefs, closeToTray })}
        />
      )}
      {isTauri() && <LoginLaunchSetting />}
    </>
  );
}
