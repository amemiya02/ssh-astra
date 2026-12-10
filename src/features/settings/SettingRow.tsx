import type { TFunction } from "i18next";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { SegmentedControl } from "@/components/SegmentedControl";
import { Button } from "@/components/ui/button";
import { showToast } from "@/features/toasts/toastStore";
import { readCommandError } from "@/lib/ipc/connect";
import { pickTerminalOutputDirectory } from "@/lib/ipc/terminal";
import { ansiHues, type AnsiHue } from "@/theme/monogram-ink";
import type { SettingRowDefinition } from "./setting-rows";
import { settingsSelectClass, useSettingRowVisible } from "./settings-view";

interface SettingRowProps {
  setting: SettingRowDefinition;
  /** Override the description when it needs values or depends on the current setting. */
  description?: string | null;
  descriptionValues?: Record<string, string | number>;
  /** The editable control or action button. */
  children?: ReactNode;
}

/** One setting: title and description on the left, its control on the right. */
export function SettingRow({ setting, description, descriptionValues, children }: SettingRowProps) {
  const { t } = useTranslation();
  const visible = useSettingRowVisible(setting);
  if (!visible) return null;
  const details = description === undefined && setting.description ? t(setting.description, descriptionValues ?? {}) : description;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 py-3">
      <div className="min-w-[min(100%,9rem)] flex-1 space-y-0.5">
        <p className="font-medium">{t(setting.title)}</p>
        {details && <p className="text-muted-foreground text-xs text-pretty">{details}</p>}
      </div>
      {children && <div className="max-w-full shrink-0 [&>*]:max-w-full [&>[role=radiogroup]]:flex-wrap">{children}</div>}
    </div>
  );
}

/** Standard localized On / Off segmented toggle control. */
export function OnOffControl({ label, value, onChange }: {
  label: string;
  value: boolean;
  onChange(enabled: boolean): void;
}) {
  const { t } = useTranslation();
  return (
    <SegmentedControl
      label={label}
      value={value ? "on" : "off"}
      options={[
        { value: "on", label: t("settings.on") },
        { value: "off", label: t("settings.off") },
      ]}
      onChange={(next) => onChange(next === "on")}
    />
  );
}

/** One boolean setting rendered as a SettingRow with an On / Off segmented control. */
export function ToggleSettingRow({ setting, value, onChange, description, descriptionValues }: {
  setting: SettingRowDefinition;
  value: boolean;
  onChange(enabled: boolean): void;
  description?: string | null;
  descriptionValues?: Record<string, string | number>;
}) {
  const { t } = useTranslation();
  return (
    <SettingRow setting={setting} description={description} descriptionValues={descriptionValues}>
      <OnOffControl label={t(setting.title)} value={value} onChange={onChange} />
    </SettingRow>
  );
}

/** One enumerated setting rendered as a SettingRow with a SegmentedControl. */
export function ChoiceSettingRow<T extends string>({
  setting,
  value,
  options,
  onChange,
  description,
  descriptionValues,
}: {
  setting: SettingRowDefinition;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange(value: T): void;
  description?: string | null;
  descriptionValues?: Record<string, string | number>;
}) {
  const { t } = useTranslation();
  return (
    <SettingRow setting={setting} description={description} descriptionValues={descriptionValues}>
      <SegmentedControl label={t(setting.title)} value={value} options={options} onChange={onChange} />
    </SettingRow>
  );
}

/** A directory-picker setting row showing the current path (or default text) with Choose and Reset buttons. */
export function DirectorySettingRow({
  setting,
  value,
  emptyLabel,
  chooseLabel,
  resetLabel,
  failedMessage,
  onChange,
}: {
  setting: SettingRowDefinition;
  value: string | null;
  emptyLabel: string;
  chooseLabel: string;
  resetLabel: string;
  failedMessage(translate: TFunction, message: string): string;
  onChange(folder: string | null): void;
}) {
  const { t } = useTranslation();
  const choose = async () => {
    try {
      const folder = await pickTerminalOutputDirectory(t(setting.title));
      if (folder !== null) onChange(folder);
    } catch (error) {
      const { message } = readCommandError(error);
      showToast((translate) => failedMessage(translate, message), "error");
    }
  };
  return (
    <SettingRow setting={setting}>
      <div className="flex min-w-0 max-w-72 flex-wrap items-center justify-end gap-2">
        <span className="text-muted-foreground w-full truncate text-right text-xs" title={value ?? undefined}>
          {value ?? emptyLabel}
        </span>
        <Button variant="outline" size="sm" onClick={() => void choose()}>
          {chooseLabel}
        </Button>
        {value && (
          <Button variant="ghost" size="sm" onClick={() => onChange(null)}>
            {resetLabel}
          </Button>
        )}
      </div>
    </SettingRow>
  );
}

/** Text vs Regular Expression matcher kind selector. */
export function PatternKindSelect({ label, value, onChange }: {
  label: string;
  value: "text" | "regex";
  onChange(kind: "text" | "regex"): void;
}) {
  const { t } = useTranslation();
  return (
    <select
      aria-label={label}
      className={settingsSelectClass}
      value={value}
      onChange={(event) => onChange(event.target.value === "regex" ? "regex" : "text")}
    >
      <option value="text">{t("settings.terminal.highlighting.text")}</option>
      <option value="regex">{t("settings.terminal.highlighting.regex")}</option>
    </select>
  );
}

/** ANSI hue swatch + selector shared by highlighting and trigger rules. */
export function AnsiHueSelect({ value, onChange }: {
  value: AnsiHue;
  onChange(hue: AnsiHue): void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-1.5">
      <span className="size-2.5 rounded-full" style={{ backgroundColor: `var(--ansi-${value})` }} />
      <select
        aria-label={t("settings.terminal.highlighting.color")}
        className={settingsSelectClass}
        value={value}
        onChange={(event) => {
          const hue = ansiHues.find((item) => item === event.target.value);
          if (hue) onChange(hue);
        }}
      >
        {ansiHues.map((hue) => (
          <option key={hue} value={hue}>{t(`settings.terminal.highlighting.colors.${hue}`)}</option>
        ))}
      </select>
    </div>
  );
}
