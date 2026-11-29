import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/SegmentedControl";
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
  type TerminalTitleSource,
} from "@/features/terminal/terminal-prefs";
import { TerminalSchemeSelect } from "@/features/terminal/TerminalSchemeSelect";
import { linkModifier } from "@/features/terminal/link-click";
import { localEchoModes } from "@/features/terminal/local-echo";
import { currentPlatform } from "@/features/workspace/shortcuts";
import { showToast } from "@/features/toasts/toastStore";
import { readCommandError } from "@/lib/ipc/connect";
import { pickTerminalOutputDirectory } from "@/lib/ipc/terminal";
import { CommitField } from "./CommitField";
import { SettingRow } from "./SettingRow";
import { ScreenSelectSettings } from "./screen-select-settings";
import { LocalShellSetting } from "./local-shell-setting";
import { settingRows } from "./setting-rows";
import { TerminalHighlightingSettings } from "./terminal-highlighting-settings";
import { TerminalSchemeSettings } from "./terminal-scheme-settings";
import { TitleTemplateSetting } from "./title-template-setting";

type BooleanPref = "ligatures" | "cursorBlink" | "copyOnSelect" | "optionAsMeta" | "ctrlCCopies" | "confirmMultilinePaste" | "confirmDangerousCommands" | "pasteImages" | "shellIntegration" | "commandHistory" | "inlineSuggestions" | "completionList" | "commandDecorations" | "commandRange" | "commandFixes" | "stickyCommand" | "autoLog" | "logTimestamps" | "inlineImages" | "showLatency" | "searchCaseSensitive" | "searchWholeWord" | "searchRegex" | "sizeOverlay" | "hidePointerWhileTyping";

export function TerminalSection() {
  const { t } = useTranslation();
  const { prefs, updatePrefs } = useTerminalPrefs();

  const toggle = (key: BooleanPref, description?: string) => {
    const setting = settingRows[key];
    const label = t(setting.title);
    return (
      <SettingRow key={key} setting={setting} description={description}>
        <SegmentedControl
          label={label}
          value={prefs[key] ? "on" : "off"}
          options={[
            { value: "on", label: t("settings.on") },
            { value: "off", label: t("settings.off") },
          ]}
          onChange={(next) => updatePrefs({ [key]: next === "on" } as Partial<TerminalPrefs>)}
        />
      </SettingRow>
    );
  };

  const numberField = (key: keyof typeof terminalNumberFields) => {
    const setting = settingRows[key];
    const label = t(setting.title);
    const { min, max, step } = terminalNumberFields[key];
    return (
      <SettingRow key={key} setting={setting} descriptionValues={{ min, max }}>
        <CommitField
          id={`settings-terminal-${key}`}
          label={label}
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

  const chooseOutputDirectory = async () => {
    try {
      const logDirectory = await pickTerminalOutputDirectory(t(settingRows.logDirectory.title));
      if (logDirectory !== null) updatePrefs({ logDirectory });
    } catch (error) {
      const { message } = readCommandError(error);
      showToast((translate) => translate("settings.terminal.logDirectory.failed", { message }), "error");
    }
  };

  const fontLabel = t(settingRows.font.title);
  const schemeLabel = t(settingRows.colorScheme.title);
  const cursorLabel = t(settingRows.cursorStyle.title);
  const separatorLabel = t(settingRows.wordSeparator.title);
  const titleLabel = t(settingRows.titleSource.title);
  const bellLabel = t(settingRows.bell.title);

  return (
    <>
      <SettingRow setting={settingRows.localShell}>
        <LocalShellSetting value={prefs.localShell} onChange={(localShell) => updatePrefs({ localShell })} />
      </SettingRow>
      <SettingRow setting={settingRows.font}>
        <CommitField
          id="settings-terminal-font"
          label={fontLabel}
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
            aria-label={schemeLabel}
            value={prefs.colorScheme}
            importedSchemes={prefs.importedSchemes}
            onValueChange={(colorScheme) => updatePrefs({ colorScheme: colorScheme ?? "app" })}
          />
        </div>
      </SettingRow>
      <TerminalSchemeSettings importedSchemes={prefs.importedSchemes} updatePrefs={updatePrefs} />
      <SettingRow setting={settingRows.cursorStyle}>
        <SegmentedControl
          label={cursorLabel}
          value={prefs.cursorStyle}
          options={cursorStyles.map((value) => ({ value, label: t(`settings.terminal.cursorStyle.options.${value}`) }))}
          onChange={(cursorStyle) => updatePrefs({ cursorStyle })}
        />
      </SettingRow>
      {toggle("cursorBlink")}
      <SettingRow setting={settingRows.wordSeparator}>
        <CommitField
          id="settings-terminal-word-separator"
          label={separatorLabel}
          value={prefs.wordSeparator}
          onCommit={(wordSeparator) => updatePrefs({ wordSeparator })}
          className="h-8 w-56 font-mono"
        />
      </SettingRow>
      <SettingRow setting={settingRows.titleSource}>
        <SegmentedControl<TerminalTitleSource>
          label={titleLabel}
          value={prefs.titleSource}
          options={terminalTitleSources.map((value) => ({ value, label: t(`settings.terminal.titleSource.options.${value}`) }))}
          onChange={(titleSource) => updatePrefs({ titleSource })}
        />
      </SettingRow>
      {prefs.titleSource === "template" && (
        <SettingRow setting={settingRows.titleTemplate}>
          <TitleTemplateSetting value={prefs.titleTemplate} onCommit={(titleTemplate) => updatePrefs({ titleTemplate })} />
        </SettingRow>
      )}
      {toggle("showLatency")}
      {toggle("sizeOverlay")}
      <SettingRow setting={settingRows.bell}>
        <SegmentedControl
          label={bellLabel}
          value={prefs.bell}
          options={terminalBellModes.map((value) => ({ value, label: t(`settings.terminal.bell.options.${value}`) }))}
          onChange={(bell) => updatePrefs({ bell })}
        />
      </SettingRow>
      <SettingRow setting={settingRows.exitBehavior}>
        <SegmentedControl
          label={t(settingRows.exitBehavior.title)}
          value={prefs.exitBehavior}
          options={terminalExitBehaviors.map((value) => ({ value, label: t(`settings.terminal.exitBehavior.options.${value}`) }))}
          onChange={(exitBehavior) => updatePrefs({ exitBehavior })}
        />
      </SettingRow>
      {currentPlatform() === "mac" ? toggle("optionAsMeta") : toggle("ctrlCCopies")}
      {toggle("copyOnSelect")}
      {toggle("hidePointerWhileTyping")}
      <SettingRow setting={settingRows.timeColumn}>
        <SegmentedControl
          label={t(settingRows.timeColumn.title)}
          value={prefs.timeColumn}
          options={terminalTimeColumns.map((value) => ({ value, label: t(`settings.terminal.timeColumn.options.${value}`) }))}
          onChange={(timeColumn) => updatePrefs({ timeColumn })}
        />
      </SettingRow>
      <SettingRow setting={settingRows.localEcho}>
        <SegmentedControl
          label={t(settingRows.localEcho.title)}
          value={prefs.localEcho}
          options={localEchoModes.map((value) => ({ value, label: t(`settings.terminal.localEcho.options.${value}`) }))}
          onChange={(localEcho) => updatePrefs({ localEcho })}
        />
      </SettingRow>
      <ScreenSelectSettings prefs={prefs} updatePrefs={updatePrefs} />
      {/* Its keys are fixed, so the row only explains them. */}
      <SettingRow setting={settingRows.browseMode} />
      <SettingRow setting={settingRows.clipboardWrites}>
        <SegmentedControl
          label={t(settingRows.clipboardWrites.title)}
          value={prefs.clipboardWrites}
          options={terminalClipboardWriteModes.map((value) => ({ value, label: t(`settings.terminal.clipboardWrites.options.${value}`) }))}
          onChange={(clipboardWrites) => updatePrefs({ clipboardWrites })}
        />
      </SettingRow>
      <SettingRow setting={settingRows.rightClick}>
        <SegmentedControl
          label={t(settingRows.rightClick.title)}
          value={prefs.rightClick}
          options={terminalRightClickModes.map((value) => ({ value, label: t(`settings.terminal.rightClick.options.${value}`) }))}
          onChange={(rightClick) => updatePrefs({ rightClick })}
        />
      </SettingRow>
      <SettingRow setting={settingRows.linkOpen} descriptionValues={{ modifier: linkModifier(currentPlatform() === "mac") }}>
        <SegmentedControl
          label={t(settingRows.linkOpen.title)}
          value={prefs.linkOpen}
          options={terminalLinkOpenModes.map((value) => ({
            value,
            label: t(`settings.terminal.linkOpen.options.${value}`, { modifier: linkModifier(currentPlatform() === "mac") }),
          }))}
          onChange={(linkOpen) => updatePrefs({ linkOpen })}
        />
      </SettingRow>
      {toggle("searchCaseSensitive")}
      {toggle("searchWholeWord")}
      {toggle("searchRegex")}
      {toggle("confirmMultilinePaste")}
      {toggle("confirmDangerousCommands")}
      {toggle("pasteImages")}
      <SettingRow setting={settingRows.remoteFileDrop}>
        <SegmentedControl
          label={t(settingRows.remoteFileDrop.title)}
          value={prefs.remoteFileDrop}
          options={terminalRemoteFileDropModes.map((value) => ({ value, label: t(`settings.terminal.remoteFileDrop.options.${value}`) }))}
          onChange={(remoteFileDrop) => updatePrefs({ remoteFileDrop })}
        />
      </SettingRow>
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
      <SettingRow setting={settingRows.logDirectory}>
        <div className="flex min-w-0 max-w-72 flex-wrap items-center justify-end gap-2">
          <span className="text-muted-foreground w-full truncate text-right text-xs" title={prefs.logDirectory ?? undefined}>
            {prefs.logDirectory ?? t("settings.terminal.logDirectory.default")}
          </span>
          <Button variant="outline" size="sm" onClick={() => void chooseOutputDirectory()}>
            {t("settings.terminal.logDirectory.choose")}
          </Button>
          {prefs.logDirectory && (
            <Button variant="ghost" size="sm" onClick={() => updatePrefs({ logDirectory: null })}>
              {t("settings.terminal.logDirectory.reset")}
            </Button>
          )}
        </div>
      </SettingRow>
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
