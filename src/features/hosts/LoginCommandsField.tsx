import { ArrowDown, ArrowUp, Plus, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { emptyLoginCommand, type LoginCommandForm } from "./hostForm";

interface LoginCommandsFieldProps {
  commands: LoginCommandForm[];
  onChange: (commands: LoginCommandForm[]) => void;
  /** Set when a delay is out of range. */
  invalid: boolean;
}

/** The Host editor's ordered post-login commands: one row each, always at least one to type in. */
export function LoginCommandsField({ commands, onChange, invalid }: LoginCommandsFieldProps) {
  const { t } = useTranslation();
  const rows = commands.length > 0 ? commands : [emptyLoginCommand];
  const update = (index: number, change: Partial<LoginCommandForm>) =>
    onChange(rows.map((row, i) => (i === index ? { ...row, ...change } : row)));
  const move = (index: number, by: -1 | 1) => {
    const next = [...rows];
    const [row] = next.splice(index, 1);
    next.splice(index + by, 0, row!);
    onChange(next);
  };
  const describedBy = invalid ? "host-form-post-login-hint host-form-post-login-error" : "host-form-post-login-hint";

  return (
    <fieldset className="grid gap-1.5">
      <legend className="mb-1.5 text-xs font-medium">{t("hosts.fields.postLoginCommands")}</legend>
      <ol className="grid gap-2">
        {rows.map((row, index) => {
          const n = index + 1;
          const id = `host-form-post-login-${index}`;
          return (
            <li key={index} className="grid gap-1.5 rounded-md border p-2">
              <Input
                id={`${id}-command`}
                aria-label={t("hosts.loginCommands.command", { n })}
                className="h-8 font-mono"
                value={row.command}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                aria-describedby="host-form-post-login-hint"
                onChange={(event) => update(index, { command: event.target.value })}
              />
              <div className="flex items-end gap-2">
                <div className="grid w-20 gap-1">
                  <Label htmlFor={`${id}-delay`} className="text-muted-foreground text-xs">
                    {t("hosts.loginCommands.delay")}
                  </Label>
                  <Input
                    id={`${id}-delay`}
                    className="h-7"
                    value={row.delaySeconds}
                    placeholder="0"
                    inputMode="decimal"
                    aria-invalid={invalid || undefined}
                    aria-describedby={describedBy}
                    onChange={(event) => update(index, { delaySeconds: event.target.value })}
                  />
                </div>
                <div className="grid min-w-0 flex-1 gap-1">
                  <Label htmlFor={`${id}-wait`} className="text-muted-foreground text-xs">
                    {t("hosts.loginCommands.waitFor")}
                  </Label>
                  <Input
                    id={`${id}-wait`}
                    className="h-7 font-mono"
                    value={row.waitFor}
                    placeholder={t("hosts.loginCommands.waitForPlaceholder")}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(event) => update(index, { waitFor: event.target.value })}
                  />
                </div>
                <div className="flex shrink-0 items-center">
                  <IconButton
                    type="button"
                    label={t("hosts.loginCommands.moveUp", { n })}
                    disabled={index === 0}
                    onClick={() => move(index, -1)}
                  >
                    <ArrowUp />
                  </IconButton>
                  <IconButton
                    type="button"
                    label={t("hosts.loginCommands.moveDown", { n })}
                    disabled={index === rows.length - 1}
                    onClick={() => move(index, 1)}
                  >
                    <ArrowDown />
                  </IconButton>
                  <IconButton
                    type="button"
                    label={t("hosts.loginCommands.remove", { n })}
                    onClick={() => onChange(rows.filter((_, i) => i !== index))}
                  >
                    <X />
                  </IconButton>
                </div>
              </div>
            </li>
          );
        })}
      </ol>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="justify-self-start"
        onClick={() => onChange([...rows, emptyLoginCommand])}
      >
        <Plus />
        {t("hosts.loginCommands.add")}
      </Button>
      <p id="host-form-post-login-hint" className="text-muted-foreground text-xs">
        {t("hosts.postLoginCommandsHint")}
      </p>
      {invalid && (
        <p id="host-form-post-login-error" className="text-destructive text-xs">
          {t("hosts.errors.loginDelay")}
        </p>
      )}
    </fieldset>
  );
}
