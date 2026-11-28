import { useTranslation } from "react-i18next";
import { Checkbox } from "@/components/ui/checkbox";
import { normalizeScreenSelectPattern, screenSelectKinds } from "@/features/terminal/screen-select";
import type { TerminalPrefs } from "@/features/terminal/terminal-prefs";
import { showToast } from "@/features/toasts/toastStore";
import { CommitField } from "./CommitField";
import { SettingRow } from "./SettingRow";
import { settingRows } from "./setting-rows";

/** What Screen select labels: the built-in kinds, and the user's own pattern. */
export function ScreenSelectSettings({ prefs, updatePrefs }: {
  prefs: TerminalPrefs;
  updatePrefs(patch: Partial<TerminalPrefs>): void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <SettingRow setting={settingRows.screenSelectKinds}>
        <ul className="grid grid-cols-2 gap-x-4 gap-y-1.5 sm:grid-cols-3" aria-label={t(settingRows.screenSelectKinds.title)}>
          {screenSelectKinds.map((kind) => {
            const label = t(`settings.terminal.screenSelectKinds.options.${kind}`);
            return (
              <li key={kind}>
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox
                    aria-label={label}
                    checked={prefs.screenSelectKinds.includes(kind)}
                    onCheckedChange={(checked) => {
                      const chosen = new Set(prefs.screenSelectKinds);
                      if (checked === true) chosen.add(kind);
                      else chosen.delete(kind);
                      updatePrefs({ screenSelectKinds: screenSelectKinds.filter((each) => chosen.has(each)) });
                    }}
                  />
                  <span aria-hidden="true">{label}</span>
                </label>
              </li>
            );
          })}
        </ul>
      </SettingRow>
      <SettingRow setting={settingRows.screenSelectPattern}>
        <CommitField
          id="settings-terminal-screen-select-pattern"
          label={t(settingRows.screenSelectPattern.title)}
          value={prefs.screenSelectPattern}
          onCommit={(raw) => {
            const pattern = raw.trim() ? normalizeScreenSelectPattern(raw) : "";
            if (raw.trim() && !pattern) showToast((translate) => translate("settings.terminal.screenSelectPattern.invalid"), "error");
            else updatePrefs({ screenSelectPattern: pattern });
          }}
          className="h-8 w-56 font-mono"
        />
      </SettingRow>
    </>
  );
}
