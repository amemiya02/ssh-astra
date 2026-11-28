import { Pencil, Plus, Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { hostTagNames, tagKey } from "@/features/hosts/host-tags";
import { useHosts } from "@/features/hosts/hostsStore";
import {
  matchesOwnSendText,
  maxTriggerCooldownSeconds,
  maxTriggerHintLength,
  maxTriggerNameLength,
  maxTriggerPatternLength,
  maxTriggerSendLength,
  maxTriggers,
  newTrigger,
  normalizeTriggers,
  triggerActionTypes,
  triggerPatternProblem,
  triggerSendText,
  triggerSetting,
  type Trigger,
  type TriggerScopeType,
} from "@/features/terminal/triggers";
import { getSetting, setSetting, useSetting } from "@/lib/storage";
import { ansiHues } from "@/theme/monogram-ink";
import { SettingRow } from "./SettingRow";
import { settingRows } from "./setting-rows";
import { useSettingRowVisible } from "./settings-view";

const selectClass = "h-8 min-w-0 rounded-md border border-input bg-surface px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring";
const scopeTypes = ["all", "tags", "hosts"] as const satisfies readonly TriggerScopeType[];

function saveRules(change: (rules: Trigger[]) => Trigger[]) {
  setSetting(triggerSetting, normalizeTriggers({ rules: change(getSetting(triggerSetting).rules) }));
}

function Choices({ label, items, chosen, onChange }: {
  label: string;
  items: readonly { id: string; name: string }[];
  chosen: readonly string[];
  onChange(id: string, included: boolean): void;
}) {
  return (
    <div role="group" aria-label={label} className="border-border grid max-h-32 gap-1 overflow-y-auto rounded-md border p-2">
      {items.map(({ id, name }) => (
        <label key={id} className="flex min-w-0 items-center gap-2 text-sm">
          <Checkbox aria-label={name} checked={chosen.includes(id)} onCheckedChange={(checked) => onChange(id, checked === true)} />
          <span aria-hidden="true" className="truncate" title={name}>{name}</span>
        </label>
      ))}
    </div>
  );
}

function TriggerEditor({ trigger, isNew, onSave, onCancel }: {
  trigger: Trigger;
  isNew: boolean;
  onSave(trigger: Trigger): void;
  onCancel(): void;
}) {
  const { t } = useTranslation();
  const ids = { name: useId(), pattern: useId(), problem: useId(), cooldown: useId(), hint: useId(), sendHelp: useId() };
  const hosts = useHosts((state) => state.tree.hosts);
  const [draft, setDraft] = useState(trigger);
  const [cooldown, setCooldown] = useState(String(trigger.cooldownSeconds));
  const update = (patch: Partial<Trigger>) => setDraft((current) => ({ ...current, ...patch }));

  const problem = triggerPatternProblem(draft.kind, draft.pattern);
  const cooldownSeconds = /^\d+$/.test(cooldown.trim()) ? Number(cooldown.trim()) : NaN;
  const { scope, action } = draft;
  const scopeEmpty = (scope.type === "tags" && !scope.tags.length) || (scope.type === "hosts" && !scope.hostIds.length);
  const sendText = action.type === "send" ? triggerSendText(action.text) : "";
  const sendEchoes = action.type === "send" && problem === null && matchesOwnSendText(draft.kind, draft.pattern, sendText);
  const valid = Boolean(draft.name.trim()) && problem === null && !scopeEmpty &&
    (action.type !== "send" || (sendText !== "" && !sendEchoes)) &&
    Number.isSafeInteger(cooldownSeconds) && cooldownSeconds <= maxTriggerCooldownSeconds;

  const tags = hostTagNames(hosts);
  const knownHosts = new Set(hosts.map(({ id }) => id));
  const hostItems = [
    ...hosts.map(({ id, name }) => ({ id, name })),
    ...(scope.type === "hosts" ? scope.hostIds.filter((id) => !knownHosts.has(id)).map((id) => ({ id, name: t("settings.triggers.removedHost") })) : []),
  ];
  const tagItems = [
    ...tags.map((tag) => ({ id: tag, name: tag })),
    ...(scope.type === "tags" ? scope.tags.filter((tag) => !tags.some((known) => tagKey(known) === tagKey(tag))).map((tag) => ({ id: tag, name: tag })) : []),
  ];

  return (
    <DialogContent showCloseButton={false} className="max-h-[calc(100dvh-2rem)] overflow-y-auto" aria-describedby={undefined}>
      <DialogHeader>
        <DialogTitle>{t(isNew ? "settings.triggers.new" : "settings.triggers.edit")}</DialogTitle>
      </DialogHeader>
      <form className="grid gap-4" onSubmit={(event) => {
        event.preventDefault();
        if (!valid) return;
        const saved = action.type === "send" ? { ...action, text: sendText } : action;
        onSave({ ...draft, name: draft.name.trim(), action: saved, cooldownSeconds });
      }}>
        <div className="grid gap-1.5">
          <label htmlFor={ids.name} className="font-medium">{t("settings.triggers.name")}</label>
          <Input id={ids.name} aria-label={t("settings.triggers.name")} maxLength={maxTriggerNameLength} value={draft.name}
            onChange={(event) => update({ name: event.target.value })} autoComplete="off" />
        </div>
        <div className="grid gap-1.5">
          <label htmlFor={ids.pattern} className="font-medium">{t("settings.triggers.pattern")}</label>
          <div className="flex flex-wrap gap-2">
            <Input id={ids.pattern} aria-label={t("settings.triggers.pattern")} value={draft.pattern}
              aria-invalid={(draft.pattern !== "" && problem !== null) || undefined}
              aria-describedby={draft.pattern !== "" && problem ? ids.problem : undefined}
              onChange={(event) => update({ pattern: event.target.value })}
              className="h-8 min-w-40 flex-1 font-mono" spellCheck={false} autoComplete="off" />
            <select aria-label={t("settings.triggers.kind")} className={selectClass} value={draft.kind}
              onChange={(event) => update({ kind: event.target.value === "regex" ? "regex" : "text" })}>
              <option value="text">{t("settings.terminal.highlighting.text")}</option>
              <option value="regex">{t("settings.terminal.highlighting.regex")}</option>
            </select>
          </div>
          {draft.pattern !== "" && problem && (
            <p id={ids.problem} role="status" className="text-destructive text-xs">
              {t(`settings.triggers.problems.${problem}`, { max: maxTriggerPatternLength })}
            </p>
          )}
        </div>
        <div className="grid gap-1.5">
          <span className="font-medium">{t("settings.triggers.action")}</span>
          <div className="flex flex-wrap gap-2">
            <select aria-label={t("settings.triggers.action")} className={selectClass} value={action.type} onChange={(event) => {
              const type = triggerActionTypes.find((value) => value === event.target.value);
              if (type === "highlight") update({ action: { type, hue: "yellow" } });
              else if (type === "hint") update({ action: { type, text: "" } });
              else if (type === "send") update({ action: { type, text: "", enter: true } });
              else if (type) update({ action: { type } });
            }}>
              {triggerActionTypes.map((type) => <option key={type} value={type}>{t(`settings.triggers.actions.${type}`)}</option>)}
            </select>
            {action.type === "highlight" && (
              <div className="flex items-center gap-1.5">
                <span className="size-2.5 rounded-full" style={{ backgroundColor: `var(--ansi-${action.hue})` }} />
                <select aria-label={t("settings.terminal.highlighting.color")} className={selectClass} value={action.hue} onChange={(event) => {
                  const hue = ansiHues.find((value) => value === event.target.value);
                  if (hue) update({ action: { type: "highlight", hue } });
                }}>
                  {ansiHues.map((hue) => <option key={hue} value={hue}>{t(`settings.terminal.highlighting.colors.${hue}`)}</option>)}
                </select>
              </div>
            )}
          </div>
          {action.type === "hint" && (
            <Input id={ids.hint} aria-label={t("settings.triggers.hint")} placeholder={t("settings.triggers.hintPlaceholder")}
              maxLength={maxTriggerHintLength} value={action.text} autoComplete="off"
              onChange={(event) => update({ action: { type: "hint", text: event.target.value } })} />
          )}
          {action.type === "send" && <>
            <Input aria-label={t("settings.triggers.sendText")} placeholder={t("settings.triggers.sendText")} aria-describedby={ids.sendHelp}
              maxLength={maxTriggerSendLength} value={action.text} autoComplete="off" spellCheck={false} className="font-mono"
              onChange={(event) => update({ action: { ...action, text: event.target.value } })} />
            <label className="flex items-center gap-2 text-sm">
              <Checkbox aria-label={t("settings.triggers.sendEnter")} checked={action.enter}
                onCheckedChange={(checked) => update({ action: { ...action, enter: checked === true } })} />
              <span aria-hidden="true">{t("settings.triggers.sendEnter")}</span>
            </label>
            {sendEchoes && <p role="status" className="text-destructive text-xs">{t("settings.triggers.problems.matchesOwnText")}</p>}
            <p id={ids.sendHelp} className="text-muted-foreground text-xs">{t("settings.triggers.sendHelp")}</p>
          </>}
        </div>
        <div className="grid gap-1.5">
          <span className="font-medium">{t("settings.triggers.scope")}</span>
          <select aria-label={t("settings.triggers.scope")} className={`${selectClass} justify-self-start`} value={scope.type} onChange={(event) => {
            const type = scopeTypes.find((value) => value === event.target.value);
            if (type === "tags") update({ scope: { type, tags: [] } });
            else if (type === "hosts") update({ scope: { type, hostIds: [] } });
            else if (type) update({ scope: { type } });
          }}>
            {scopeTypes.map((type) => <option key={type} value={type}>{t(`settings.triggers.scopes.${type}`)}</option>)}
          </select>
          {scope.type === "tags" && (tagItems.length
            ? <Choices label={t("settings.triggers.tags")} items={tagItems} chosen={scope.tags}
              onChange={(tag, included) => update({ scope: { type: "tags", tags: included ? [...scope.tags, tag] : scope.tags.filter((item) => item !== tag) } })} />
            : <p className="text-muted-foreground text-xs">{t("settings.triggers.noTags")}</p>)}
          {scope.type === "hosts" && (hostItems.length
            ? <Choices label={t("settings.triggers.hosts")} items={hostItems} chosen={scope.hostIds}
              onChange={(id, included) => update({ scope: { type: "hosts", hostIds: included ? [...scope.hostIds, id] : scope.hostIds.filter((item) => item !== id) } })} />
            : <p className="text-muted-foreground text-xs">{t("settings.triggers.noHosts")}</p>)}
        </div>
        <div className="grid gap-1.5">
          <label htmlFor={ids.cooldown} className="font-medium">{t("settings.triggers.cooldown")}</label>
          <Input id={ids.cooldown} aria-label={t("settings.triggers.cooldown")} inputMode="numeric" className="w-28" value={cooldown}
            onChange={(event) => setCooldown(event.target.value)} autoComplete="off" />
          <p className="text-muted-foreground text-xs">{t("settings.triggers.cooldownHelp")}</p>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel}>{t("settings.triggers.cancel")}</Button>
          <Button type="submit" disabled={!valid}>{t("settings.triggers.save")}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

function TriggerSummary({ trigger: { pattern, action, scope, cooldownSeconds } }: { trigger: Trigger }) {
  const { t } = useTranslation();
  const scopeText = scope.type === "tags"
    ? t("settings.triggers.summary.tags", { tags: scope.tags.join(", ") })
    : scope.type === "hosts"
      ? t("settings.triggers.summary.hosts", { count: scope.hostIds.length })
      : t("settings.triggers.scopes.all");
  const details = [t(`settings.triggers.actions.${action.type}`), scopeText, t("settings.triggers.summary.cooldown", { count: cooldownSeconds })];
  return (
    <p className="text-muted-foreground truncate text-xs">
      <span className="font-mono">{pattern}</span> · {details.join(" · ")}
    </p>
  );
}

/** Settings → Triggers: the list of Triggers, edited one at a time in a dialog. */
export function TriggersSection() {
  const { t } = useTranslation();
  const [{ rules }] = useSetting(triggerSetting);
  const [editing, setEditing] = useState<Trigger>();
  const visible = useSettingRowVisible(settingRows.triggers);
  if (!visible) return null;

  return (
    <div className="pb-3">
      <SettingRow setting={settingRows.triggers} descriptionValues={{ max: maxTriggers }} />
      <div className="space-y-2">
        {rules.length > 0 && (
          <ul className="space-y-2" aria-label={t(settingRows.triggers.title)}>
            {rules.map((rule) => (
              <li key={rule.id} className="border-border flex items-center gap-2 rounded-md border px-2 py-1.5">
                <Checkbox aria-label={t("settings.triggers.enabled", { name: rule.name })} checked={rule.enabled}
                  onCheckedChange={(checked) => saveRules((all) => all.map((item) => item.id === rule.id ? { ...item, enabled: checked === true } : item))} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{rule.name}</p>
                  <TriggerSummary trigger={rule} />
                </div>
                <Button type="button" variant="ghost" size="icon-sm" aria-label={t("settings.triggers.editNamed", { name: rule.name })}
                  onClick={() => setEditing(rule)}>
                  <Pencil />
                </Button>
                <Button type="button" variant="ghost" size="icon-sm" aria-label={t("settings.triggers.remove", { name: rule.name })}
                  onClick={() => saveRules((all) => all.filter((item) => item.id !== rule.id))}>
                  <Trash2 />
                </Button>
              </li>
            ))}
          </ul>
        )}
        <Button type="button" variant="outline" size="sm" disabled={rules.length >= maxTriggers}
          onClick={() => setEditing(newTrigger(crypto.randomUUID()))}>
          <Plus />
          {t("settings.triggers.add")}
        </Button>
      </div>
      <Dialog open={editing !== undefined} onOpenChange={(open) => !open && setEditing(undefined)}>
        {editing && <TriggerEditor key={editing.id} trigger={editing} isNew={!rules.some(({ id }) => id === editing.id)} onCancel={() => setEditing(undefined)} onSave={(saved) => {
          saveRules((all) => all.some(({ id }) => id === saved.id) ? all.map((item) => item.id === saved.id ? saved : item) : [...all, saved]);
          setEditing(undefined);
        }} />}
      </Dialog>
    </div>
  );
}
