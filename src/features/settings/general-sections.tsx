import { useTranslation } from "react-i18next";
import { generalSetting, languagePreferences } from "@/i18n/language";
import { useSetting } from "@/lib/storage";
import { useTheme } from "@/theme/theme-context";
import { interfaceZoom } from "@/theme/theme";
import { CommitField } from "./CommitField";
import { ChoiceSettingRow, SettingRow, ToggleSettingRow } from "./SettingRow";
import { settingRows } from "./setting-rows";
import { settingsSelectClass, useSettingRowVisible, withCurrentChoice } from "./settings-view";
import { ThemeGallery } from "./theme-gallery";
import { WorkspaceSection } from "./workspace-section";

const zoomPresets = Array.from(
  { length: (interfaceZoom.max - interfaceZoom.min) / interfaceZoom.step + 1 },
  (_, index) => interfaceZoom.min + index * interfaceZoom.step,
);

function InterfaceZoomRow() {
  const { t } = useTranslation();
  const { settings, setZoom } = useTheme();
  const options = withCurrentChoice(zoomPresets, settings.zoom);
  return (
    <SettingRow setting={settingRows.interfaceZoom}>
      <select
        aria-label={t(settingRows.interfaceZoom.title)}
        className={`${settingsSelectClass} tabular-nums`}
        value={settings.zoom}
        onChange={(event) => setZoom(Number(event.target.value))}
      >
        {options.map((percent) => <option key={percent} value={percent}>{percent}%</option>)}
      </select>
    </SettingRow>
  );
}

function InterfaceFontRow() {
  const { t } = useTranslation();
  const { settings, setFontFamily } = useTheme();
  return (
    <SettingRow setting={settingRows.interfaceFont}>
      <CommitField
        id="settings-interface-font"
        label={t(settingRows.interfaceFont.title)}
        placeholder={t("settings.interfaceFont.system")}
        className="h-8 w-52 max-w-full"
        value={settings.fontFamily}
        onCommit={setFontFamily}
      />
    </SettingRow>
  );
}

export function AppearanceSection() {
  const { settings, theme, setTheme } = useTheme();
  const showGallery = useSettingRowVisible(settingRows.themeGallery);
  return (
    <>
      <ToggleSettingRow
        setting={settingRows.followAppearance}
        value={settings.theme === "system"}
        // Turning it off keeps the theme being painted, so nothing changes until a card is picked.
        onChange={(follow) => setTheme(follow ? "system" : theme.id)}
      />
      {showGallery && <ThemeGallery />}
    </>
  );
}

function LanguageSection() {
  const { t } = useTranslation();
  const [general, setGeneral] = useSetting(generalSetting);
  return (
    <ChoiceSettingRow
      setting={settingRows.language}
      value={general.language}
      options={languagePreferences.map((value) => ({ value, label: t(`settings.language.options.${value}`) }))}
      onChange={(language) => setGeneral({ ...general, language })}
    />
  );
}

export function AppearanceCategory() {
  return (
    <>
      <InterfaceZoomRow />
      <InterfaceFontRow />
      <AppearanceSection />
      <WorkspaceSection />
      <LanguageSection />
    </>
  );
}
