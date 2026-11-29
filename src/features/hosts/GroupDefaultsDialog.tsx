import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ProxyFields } from "@/features/connect/ProxyFields";
import { inheritedProxyForm } from "@/features/connect/proxy-form";
import { TerminalSchemeSelect } from "@/features/terminal/TerminalSchemeSelect";
import { useTerminalPrefs } from "@/features/terminal/terminal-prefs-context";
import type { TerminalColorScheme } from "@/theme/terminal-themes";
import { readCommandError } from "@/lib/ipc/connect";
import type { Group, GroupDefaults, GroupId, Host, HostDefaultField } from "@/lib/ipc/hosts";
import { HostTagInput } from "./HostTagInput";
import { InheritedNote } from "./InheritedNote";
import { appendHostTag } from "./host-tags";
import {
  groupDefaultsFormFrom,
  inheritedValue,
  parseGroupDefaultsForm,
  type GroupDefaultsFormErrors,
  type GroupDefaultsFormValues,
} from "./group-defaults";

/** Sentinel for "no Jump host": Radix Select reserves the empty string. */
const NONE = "none";

/** Edits what a Group gives the Hosts inside it (and inside its Groups). */
export function GroupDefaultsDialogContent({
  group,
  groups,
  hosts,
  save,
  onClose,
}: {
  group: Group;
  groups: Group[];
  /** Hosts that can be picked as the Jump host. */
  hosts: Host[];
  save(id: GroupId, defaults: GroupDefaults): Promise<void>;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const { prefs: { importedSchemes } } = useTerminalPrefs();
  const [values, setValues] = useState<GroupDefaultsFormValues>(() => groupDefaultsFormFrom(group.defaults));
  const [tagInput, setTagInput] = useState("");
  const [errors, setErrors] = useState<GroupDefaultsFormErrors>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const outer = <F extends HostDefaultField>(field: F) => inheritedValue(groups, group.parentId, field);
  const outerJump = outer("jumpHost");
  const hostName = (id: string) => hosts.find((host) => host.id === id)?.name ?? "";

  const text = (field: "user" | "port" | "keepaliveSeconds", inputMode?: "numeric") => {
    const id = `group-defaults-${field}`;
    const inherited = outer(field);
    const error = field === "user" ? undefined : errors[field];
    const label = field === "keepaliveSeconds" ? t("hosts.fields.keepaliveSeconds") : t(`hosts.fields.${field}`);
    return (
      <div className="grid gap-1.5">
        <Label htmlFor={id} className="text-xs">{label}</Label>
        <Input
          id={id}
          className="h-8"
          value={values[field]}
          placeholder={inherited ? String(inherited.value) : undefined}
          inputMode={inputMode}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          aria-invalid={error ? true : undefined}
          aria-describedby={[error && `${id}-error`, inherited && `${id}-inherited`].filter(Boolean).join(" ") || undefined}
          onChange={(event) => setValues((v) => ({ ...v, [field]: event.target.value }))}
        />
        {error && <p id={`${id}-error`} className="text-destructive text-xs">{t(`hosts.errors.${error}`)}</p>}
        <InheritedNote
          id={`${id}-inherited`}
          from={inherited?.group}
          value={inherited && String(inherited.value)}
          own={values[field].trim() !== ""}
          onReset={() => setValues((v) => ({ ...v, [field]: "" }))}
        />
      </div>
    );
  };

  return (
    <DialogContent showCloseButton={false} className="max-h-[calc(100vh-2rem)] max-w-[calc(100%-2rem)] overflow-y-auto p-5 sm:max-w-120">
      <form
        className="grid gap-3.5"
        onSubmit={(event) => {
          event.preventDefault();
          if (saving) return;
          const result = parseGroupDefaultsForm({ ...values, tags: appendHostTag(values.tags, tagInput) });
          setErrors(result.ok ? {} : result.errors);
          setSaveError(null);
          if (!result.ok) return;
          setSaving(true);
          save(group.id, result.defaults).then(onClose, (e: unknown) => {
            setSaveError(t("hosts.groupDefaults.saveFailed", { message: readCommandError(e).message }));
            setSaving(false);
          });
        }}
      >
        <DialogHeader>
          <DialogTitle>{t("hosts.groupDefaults.title", { name: group.name })}</DialogTitle>
          <DialogDescription>{t("hosts.groupDefaults.description")}</DialogDescription>
        </DialogHeader>
        {text("user")}
        {text("port", "numeric")}
        <div className="grid gap-1.5">
          <Label htmlFor="group-defaults-jump-host" className="text-xs">{t("hosts.fields.jumpHost")}</Label>
          <Select
            value={values.jumpHost || NONE}
            onValueChange={(value) => setValues((v) => ({ ...v, jumpHost: value === NONE ? "" : value }))}
          >
            <SelectTrigger id="group-defaults-jump-host" size="sm" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>
                {outerJump
                  ? t("hosts.inherited.fromValue", { group: outerJump.group.name, value: hostName(outerJump.value) })
                  : t("hosts.groupDefaults.noJumpHost")}
              </SelectItem>
              {hosts.map((host) => (
                <SelectItem key={host.id} value={host.id}>{host.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <HostTagInput
          hosts={hosts}
          tags={values.tags}
          value={tagInput}
          onInput={setTagInput}
          onChange={(tags) => setValues((v) => ({ ...v, tags }))}
        />
        <div className="grid gap-1.5">
          <ProxyFields
            id="group-defaults-proxy"
            values={values.proxy ?? inheritedProxyForm}
            errors={errors}
            onChange={(proxy) => setValues((v) => ({ ...v, proxy }))}
          />
          <p className="text-muted-foreground text-xs">{t("hosts.groupDefaults.proxyHint")}</p>
        </div>
        {text("keepaliveSeconds", "numeric")}
        <div className="grid gap-1.5">
          <Label htmlFor="group-defaults-terminal-scheme" className="text-xs">{t("hosts.fields.terminalScheme")}</Label>
          <TerminalSchemeSelect
            id="group-defaults-terminal-scheme"
            value={values.terminalScheme as TerminalColorScheme | undefined}
            importedSchemes={importedSchemes}
            inheritLabel={t("hosts.groupDefaults.terminalScheme")}
            onValueChange={(terminalScheme) => setValues((v) => ({ ...v, terminalScheme }))}
          />
        </div>
        {saveError && <p role="alert" className="text-destructive text-xs">{saveError}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>{t("hosts.cancel")}</Button>
          <Button type="submit" size="sm" disabled={saving}>{t("hosts.save")}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
