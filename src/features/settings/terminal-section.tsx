import { useTranslation } from "react-i18next";
import { useTerminalPrefs } from "@/features/terminal/terminal-prefs-context";
import {
  cursorStyles,
  normalizeCommandNames,
  normalizeLogNameTemplate,
  terminalBellModes,
  terminalExitBehaviors,
  terminalTimeColumns,
  terminalClipboardWriteModes,
  terminalRemoteFileDropModes,
  terminalRightClickModes,
  terminalLinkOpenModes,
  terminalNumberFields,
  terminalTitleSources,
  type TerminalPrefs,
} from "@/features/terminal/terminal-prefs";
import { TerminalSchemeSelect } from "@/features/terminal/TerminalSchemeSelect";
import { linkModifier } from "@/features/terminal/link-click";
import { localEchoModes } from "@/features/terminal/local-echo";
import { currentPlatform } from "@/features/workspace/shortcuts";
import { CommitField } from "./CommitField";
import { ChoiceSettingRow, DirectorySettingRow, SettingRow, ToggleSettingRow } from "./SettingRow";
import { ScreenSelectSettings } from "./screen-select-settings";
import { LocalShellSetting } from "./local-shell-setting";
import { settingRows } from "./setting-rows";
import { TerminalHighlightingSettings } from "./terminal-highlighting-settings";
import { TerminalSchemeSettings } from "./terminal-scheme-settings";
import { TitleTemplateSetting } from "./title-template-setting";

type BooleanPref = "ligatures" | "cursorBlink" | "copyOnSelect" | "optionAsMeta" | "ctrlCCopies" | "confirmMultilinePaste" | "confirmDangerousCommands" | "pasteImages" | "shellIntegration" | "commandHistory" | "inlineSuggestions" | "completionList" | "commandDecorations" | "commandRange" | "commandFixes" | "stickyCommand" | "autoLog" | "logTimestamps" | "inlineImages" | "showLatency" | "searchCaseSensitive" | "searchWholeWord" | "searchRegex" | "sizeOverlay" | "hidePointerWhileTyping";
type ChoicePref = "cursorStyle" | "titleSource" | "bell" | "exitBehavior" | "timeColumn" | "localEcho" | "clipboardWrites" | "rightClick" | "linkOpen" | "remoteFileDrop";

export function TerminalSection() {
  const { t } = useTranslation();
  const { prefs, updatePrefs } = useTerminalPrefs();

  const toggle = (key: BooleanPref, description?: string) => (
    <ToggleSettingRow
      key={key}
      setting={settingRows[key]}
      description={description}
      value={prefs[key]}
      onChange={(next) => updatePrefs({ [key]: next } as Partial<TerminalPrefs>)}
    />
  );

  const choice = <K extends ChoicePref>(
    key: K,
    values: readonly TerminalPrefs[K][],
    labelOf: (value: TerminalPrefs[K]) => string,
    descriptionValues?: Record<string, string | number>,
  ) => (
    <ChoiceSettingRow
      setting={settingRows[key]}
      descriptionValues={descriptionValues}
      value={prefs[key]}
      options={values.map((value) => ({ value, label: labelOf(value) }))}
      onChange={(next) => updatePrefs({ [key]: next } as Partial<TerminalPrefs>)}
    />
  );

  const numberField = (key: keyof typeof terminalNumberFields) => {
    const setting = settingRows[key];
    const { min, max, step } = terminalNumberFields[key];
    return (
      <SettingRow key={key} setting={setting} descriptionValues={{ min, max }}>
        <CommitField
          id={`settings-terminal-${key}`}
          label={t(setting.title)}
          type="number"
          inputMode={key === "lineHeight" ? "decimal" : "numeric"}
          min={min}
          max={max}
          step={step}
          value={String(prefs[key])}
          onCommit={(raw) => {
            const value = Number(raw);
            if (raw.trim() && Number.isFinite(value)) updatePrefs({ [key]: value });
          }}
          className="h-8 w-20 tabular-nums"
        />
      </SettingRow>
    );
  };

  const modifier = linkModifier(currentPlatform() === "mac");

  return (
    <>
      <SettingRow setting={settingRows.localShell}>
        <LocalShellSetting value={prefs.localShell} onChange={(localShell) => updatePrefs({ localShell })} />
      </SettingRow>
      <SettingRow setting={settingRows.font}>
        <CommitField
          id="settings-terminal-font"
          label={t(settingRows.font.title)}
          value={prefs.fontFamily}
          onCommit={(fontFamily) => updatePrefs({ fontFamily })}
          className="h-8 w-56 font-mono"
        />
      </SettingRow>
      {numberField("fontSize")}
      {numberField("fontWeight")}
      {numberField("lineHeight")}
      {numberField("letterSpacing")}
      {toggle("ligatures")}
      <SettingRow setting={settingRows.colorScheme}>
        <div className="w-56">
          <TerminalSchemeSelect
            id="settings-terminal-scheme"
            aria-label={t(settingRows.colorScheme.title)}
            value={prefs.colorScheme}
            importedSchemes={prefs.importedSchemes}
            onValueChange={(colorScheme) => updatePrefs({ colorScheme: colorScheme ?? "app" })}
          />
        </div>
      </SettingRow>
      <TerminalSchemeSettings importedSchemes={prefs.importedSchemes} updatePrefs={updatePrefs} />
      {choice("cursorStyle", cursorStyles, (value) => t(`settings.terminal.cursorStyle.options.${value}`))}
      {toggle("cursorBlink")}
      <SettingRow setting={settingRows.wordSeparator}>
        <CommitField
          id="settings-terminal-word-separator"
          label={t(settingRows.wordSeparator.title)}
          value={prefs.wordSeparator}
          onCommit={(wordSeparator) => updatePrefs({ wordSeparator })}
          className="h-8 w-56 font-mono"
        />
      </SettingRow>
      {choice("titleSource", terminalTitleSources, (value) => t(`settings.terminal.titleSource.options.${value}`))}
      {prefs.titleSource === "template" && (
        <SettingRow setting={settingRows.titleTemplate}>
          <TitleTemplateSetting value={prefs.titleTemplate} onCommit={(titleTemplate) => updatePrefs({ titleTemplate })} />
        </SettingRow>
      )}
      {toggle("showLatency")}
      {toggle("sizeOverlay")}
      {choice("bell", terminalBellModes, (value) => t(`settings.terminal.bell.options.${value}`))}
      {choice("exitBehavior", terminalExitBehaviors, (value) => t(`settings.terminal.exitBehavior.options.${value}`))}
      {currentPlatform() === "mac" ? toggle("optionAsMeta") : toggle("ctrlCCopies")}
      {toggle("copyOnSelect")}
      {toggle("hidePointerWhileTyping")}
      {choice("timeColumn", terminalTimeColumns, (value) => t(`settings.terminal.timeColumn.options.${value}`))}
      {choice("localEcho", localEchoModes, (value) => t(`settings.terminal.localEcho.options.${value}`))}
      <ScreenSelectSettings prefs={prefs} updatePrefs={updatePrefs} />
      {/* Its keys are fixed, so the row only explains them. */}
      <SettingRow setting={settingRows.browseMode} />
      {choice("clipboardWrites", terminalClipboardWriteModes, (value) => t(`settings.terminal.clipboardWrites.options.${value}`))}
      {choice("rightClick", terminalRightClickModes, (value) => t(`settings.terminal.rightClick.options.${value}`))}
      {choice("linkOpen", terminalLinkOpenModes, (value) => t(`settings.terminal.linkOpen.options.${value}`, { modifier }), { modifier })}
      {toggle("searchCaseSensitive")}
      {toggle("searchWholeWord")}
      {toggle("searchRegex")}
      {toggle("confirmMultilinePaste")}
      {toggle("confirmDangerousCommands")}
      {toggle("pasteImages")}
      {choice("remoteFileDrop", terminalRemoteFileDropModes, (value) => t(`settings.terminal.remoteFileDrop.options.${value}`))}
      {toggle("shellIntegration")}
      {toggle("commandHistory", !prefs.shellIntegration
        ? t("settings.terminal.commandHistory.shellIntegrationDisabled")
        : undefined)}
      {numberField("commandHistoryDays")}
      {toggle("inlineSuggestions")}
      {toggle("completionList")}
      {toggle("commandDecorations")}
      {toggle("commandRange")}
      {toggle("commandFixes")}
      {toggle("stickyCommand")}
      <SettingRow setting={settingRows.stickyCommandExclude}>
        <CommitField
          id="settings-terminal-sticky-command-exclude"
          label={t(settingRows.stickyCommandExclude.title)}
          value={prefs.stickyCommandExclude.join(" ")}
          onCommit={(raw) => updatePrefs({ stickyCommandExclude: normalizeCommandNames(raw.split(/\s+/)) })}
          className="h-8 w-56 font-mono"
        />
      </SettingRow>
      {toggle("autoLog")}
      <DirectorySettingRow
        setting={settingRows.logDirectory}
        value={prefs.logDirectory}
        emptyLabel={t("settings.terminal.logDirectory.default")}
        chooseLabel={t("settings.terminal.logDirectory.choose")}
        resetLabel={t("settings.terminal.logDirectory.reset")}
        failedMessage={(translate, message) => translate("settings.terminal.logDirectory.failed", { message })}
        onChange={(logDirectory) => updatePrefs({ logDirectory })}
      />
      <SettingRow setting={settingRows.logNameTemplate}>
        <CommitField
          id="settings-terminal-log-name-template"
          label={t(settingRows.logNameTemplate.title)}
          value={prefs.logNameTemplate}
          onCommit={(raw) => updatePrefs({ logNameTemplate: normalizeLogNameTemplate(raw) })}
          className="h-8 w-56 font-mono"
        />
      </SettingRow>
      {toggle("logTimestamps")}
      {numberField("logRetentionDays")}
      {numberField("logRetentionMiB")}
      {toggle("inlineImages")}
      <TerminalHighlightingSettings config={prefs.highlighting} updatePrefs={updatePrefs} />
    </>
  );
}
