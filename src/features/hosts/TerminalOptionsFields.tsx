import { Plus, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { currentPlatform } from "@/features/workspace/shortcuts";
import { terminalSetting } from "@/features/terminal/terminal-prefs";
import type { AltKey, TerminalDelete } from "@/lib/ipc/hosts";
import { useSetting } from "@/lib/storage";
import {
  maxEnvironmentVariables, maxIdleKeepaliveSeconds, minIdleKeepaliveSeconds, terminalDirectoryModes,
  type HostFormError, type HostFormValues, type TerminalDirectoryMode,
} from "./hostForm";

type TerminalOptionValues = Pick<
  HostFormValues,
  "terminalDirectoryMode" | "terminalDirectory" | "terminalType" | "environment" | "terminalDelete" | "altKey" | "idleKeepalive" | "idleKeepaliveSeconds"
>;
type CheckedField = "terminalDirectory" | "terminalType" | "environment" | "idleKeepaliveSeconds";

interface TerminalOptionsFieldsProps {
  values: TerminalOptionValues;
  errors: Partial<Record<CheckedField, HostFormError>>;
  onChange: (change: Partial<TerminalOptionValues>) => void;
}

const inputProps = { autoCapitalize: "off", autoCorrect: "off", spellCheck: false } as const;

/** The Host editor's Terminal options: start directory, `TERM`, environment variables, Delete and Alt keys, idle keepalive. */
export function TerminalOptionsFields({ values, errors, onChange }: TerminalOptionsFieldsProps) {
  const { t } = useTranslation();
  // Idle keepalive needs Shell integration to know the shell waits at an empty prompt.
  const [{ shellIntegration }] = useSetting(terminalSetting);
  const rows = values.environment.length > 0 ? values.environment : [{ name: "", value: "" }];
  const updateRow = (index: number, change: Partial<{ name: string; value: string }>) =>
    onChange({ environment: rows.map((row, i) => (i === index ? { ...row, ...change } : row)) });
  const error = (field: CheckedField, hint: string) => ({
    "aria-invalid": errors[field] ? true : undefined,
    "aria-describedby": errors[field] ? `${hint} host-form-${field}-error` : hint,
  });
  const errorText = (field: CheckedField) => errors[field] && (
    <p id={`host-form-${field}-error`} className="text-destructive text-xs">{t(`hosts.errors.${errors[field]}`)}</p>
  );

  return (
    <>
      <div className="grid gap-1.5">
        <Label htmlFor="host-form-terminal-directory-mode" className="text-xs">{t("hosts.fields.terminalDirectory")}</Label>
        <Select
          value={values.terminalDirectoryMode}
          onValueChange={(mode) => onChange({ terminalDirectoryMode: mode as TerminalDirectoryMode })}
        >
          <SelectTrigger id="host-form-terminal-directory-mode" size="sm" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {terminalDirectoryModes.map((mode) => (
              <SelectItem key={mode} value={mode}>{t(`hosts.terminalDirectory.${mode}`)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        {values.terminalDirectoryMode === "path" && (
          <div className="grid gap-1">
            <Label htmlFor="host-form-terminal-directory" className="text-muted-foreground text-xs">
              {t("hosts.fields.startDirectory")}
            </Label>
            <Input
              id="host-form-terminal-directory"
              className="h-8 font-mono"
              value={values.terminalDirectory}
              placeholder="~/"
              {...inputProps}
              {...error("terminalDirectory", "host-form-terminal-directory-hint")}
              onChange={(event) => onChange({ terminalDirectory: event.target.value })}
            />
          </div>
        )}
        <p id="host-form-terminal-directory-hint" className="text-muted-foreground text-xs">{t("hosts.terminalDirectoryHint")}</p>
        {errorText("terminalDirectory")}
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="host-form-terminal-type" className="text-xs">{t("hosts.fields.terminalType")}</Label>
        <Input
          id="host-form-terminal-type"
          className="h-8 font-mono"
          value={values.terminalType}
          placeholder="xterm-256color"
          {...inputProps}
          {...error("terminalType", "host-form-terminal-type-hint")}
          onChange={(event) => onChange({ terminalType: event.target.value })}
        />
        <p id="host-form-terminal-type-hint" className="text-muted-foreground text-xs">{t("hosts.terminalTypeHint")}</p>
        {errorText("terminalType")}
      </div>
      <fieldset className="grid gap-1.5">
        <legend className="mb-1.5 text-xs font-medium">{t("hosts.fields.environment")}</legend>
        <ol className="grid gap-1.5">
          {rows.map((row, index) => {
            const n = index + 1;
            const id = `host-form-environment-${index}`;
            return (
              <li key={index} className="flex items-center gap-1.5">
                <Label htmlFor={`${id}-name`} className="sr-only">{t("hosts.environment.name", { n })}</Label>
                <Input
                  id={`${id}-name`}
                  className="h-7 w-2/5 font-mono"
                  value={row.name}
                  placeholder="NAME"
                  {...inputProps}
                  {...error("environment", "host-form-environment-hint")}
                  onChange={(event) => updateRow(index, { name: event.target.value })}
                />
                <Label htmlFor={`${id}-value`} className="sr-only">{t("hosts.environment.value", { n })}</Label>
                <Input
                  id={`${id}-value`}
                  className="h-7 min-w-0 flex-1 font-mono"
                  value={row.value}
                  {...inputProps}
                  onChange={(event) => updateRow(index, { value: event.target.value })}
                />
                <IconButton
                  type="button"
                  label={t("hosts.environment.remove", { n })}
                  onClick={() => onChange({ environment: rows.filter((_, i) => i !== index) })}
                >
                  <X />
                </IconButton>
              </li>
            );
          })}
        </ol>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="justify-self-start"
          disabled={rows.length >= maxEnvironmentVariables}
          onClick={() => onChange({ environment: [...rows, { name: "", value: "" }] })}
        >
          <Plus />
          {t("hosts.environment.add")}
        </Button>
        <p id="host-form-environment-hint" className="text-muted-foreground text-xs">{t("hosts.environmentHint")}</p>
        {errorText("environment")}
      </fieldset>
      <div className="grid grid-cols-2 gap-3.5">
        <div className="grid gap-1.5">
          <Label htmlFor="host-form-terminal-delete" className="text-xs">{t("hosts.fields.terminalDelete")}</Label>
          <Select value={values.terminalDelete} onValueChange={(value) => onChange({ terminalDelete: value as TerminalDelete })}>
            <SelectTrigger id="host-form-terminal-delete" size="sm" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="vt220">ESC [3~</SelectItem>
              <SelectItem value="del">DEL</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {/* The Option key is a macOS choice, like the `optionAsMeta` setting it overrides. */}
        {currentPlatform() === "mac" && (
          <div className="grid gap-1.5">
            <Label htmlFor="host-form-alt-key" className="text-xs">{t("hosts.fields.altKey")}</Label>
            <Select value={values.altKey} onValueChange={(value) => onChange({ altKey: value as AltKey | "setting" })}>
              <SelectTrigger id="host-form-alt-key" size="sm" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="setting">{t("hosts.altKey.setting")}</SelectItem>
                <SelectItem value="meta">{t("hosts.altKey.meta")}</SelectItem>
                <SelectItem value="characters">{t("hosts.altKey.characters")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        )}
      </div>
      <div className="flex items-start gap-2">
        <Checkbox
          id="host-form-idle-keepalive"
          checked={values.idleKeepalive}
          disabled={!shellIntegration && !values.idleKeepalive}
          aria-describedby={shellIntegration ? "host-form-idle-keepalive-hint" : "host-form-idle-keepalive-hint host-form-idle-keepalive-unavailable"}
          onCheckedChange={(checked) => onChange({ idleKeepalive: checked === true })}
        />
        <div className="grid min-w-0 flex-1 gap-1.5">
          <Label htmlFor="host-form-idle-keepalive" className="text-xs">{t("hosts.fields.idleKeepalive")}</Label>
          {values.idleKeepalive && (
            <div className="flex items-center gap-1.5">
              <Label htmlFor="host-form-idle-keepalive-seconds" className="text-muted-foreground text-xs">
                {t("hosts.idleKeepalive.after")}
              </Label>
              <Input
                id="host-form-idle-keepalive-seconds"
                className="h-7 w-20"
                inputMode="numeric"
                value={values.idleKeepaliveSeconds}
                {...error("idleKeepaliveSeconds", "host-form-idle-keepalive-hint")}
                onChange={(event) => onChange({ idleKeepaliveSeconds: event.target.value })}
              />
              <span className="text-muted-foreground text-xs">{t("hosts.idleKeepalive.seconds")}</span>
            </div>
          )}
          <p id="host-form-idle-keepalive-hint" className="text-muted-foreground text-xs">{t("hosts.idleKeepaliveHint", { min: minIdleKeepaliveSeconds, max: maxIdleKeepaliveSeconds })}</p>
          {!shellIntegration && (
            <p id="host-form-idle-keepalive-unavailable" className="text-muted-foreground text-xs">
              {t("hosts.idleKeepalive.shellIntegrationOff")}
            </p>
          )}
          {errorText("idleKeepaliveSeconds")}
        </div>
      </div>
    </>
  );
}
