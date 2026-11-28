import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { Host, HostId } from "@/lib/ipc/hosts";
import type { Snippet, SnippetDraft, SnippetImportReport } from "@/lib/ipc/snippets";
import type { SnippetShell } from "./snippet-escape";
import { useFieldLabel } from "./snippet-field-label";
import { contextVariables, type parseSnippet, type SecretRange, type SnippetContext } from "./snippet-template";

const newSnippet: SnippetDraft = { name: "", command: "", group: null, hostIds: [], sendEnter: true };
const dialogClass = "max-h-[calc(100dvh-2rem)] overflow-y-auto";

interface MutationDialogProps {
  busy: boolean;
  error: string | null;
  onCancel(): void;
}

export function SnippetEditor({ snippet, hosts, busy, error, onSave, onCancel }: MutationDialogProps & {
  snippet?: Snippet;
  hosts: readonly Host[];
  onSave(draft: SnippetDraft): void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(() => {
    if (!snippet) return newSnippet;
    const { name, command, group, hostIds, sendEnter } = snippet;
    return { name, command, group, hostIds, sendEnter };
  });
  const syntaxId = useId();
  const knownIds = new Set(hosts.map((host) => host.id));
  const deletedIds = draft.hostIds.filter((id) => !knownIds.has(id));

  function setHost(id: HostId, included: boolean) {
    setDraft({ ...draft, hostIds: included ? [...draft.hostIds, id] : draft.hostIds.filter((hostId) => hostId !== id) });
  }

  return (
    <DialogContent showCloseButton={false} className={dialogClass} aria-describedby={undefined}>
      <DialogHeader>
        <DialogTitle>{t(snippet ? "snippets.edit" : "snippets.new")}</DialogTitle>
      </DialogHeader>
      <form className="grid gap-4" onSubmit={(event) => {
        event.preventDefault();
        if (!busy && draft.name.trim() && draft.command.trim()) onSave(draft);
      }}>
        <label className="grid gap-1.5 font-medium">
          {t("snippets.name")}
          <Input required value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
        </label>
        <label className="grid gap-1.5 font-medium">
          {t("snippets.command")}
          <textarea
            required
            spellCheck={false}
            rows={5}
            aria-describedby={syntaxId}
            className="border-input bg-background focus-visible:ring-ring min-w-0 resize-y rounded-md border px-3 py-2 font-mono text-sm font-normal outline-none focus-visible:ring-1"
            value={draft.command}
            onChange={(event) => setDraft({ ...draft, command: event.target.value })}
          />
        </label>
        <VariableHelp id={syntaxId} />
        <label className="grid gap-1.5 font-medium">
          {t("snippets.group")}
          <Input value={draft.group ?? ""} onChange={(event) => setDraft({ ...draft, group: event.target.value })} />
        </label>
        <fieldset className="grid min-w-0 gap-1.5">
          <legend className="mb-1 font-medium">{t("snippets.hostScope")}</legend>
          <p className="text-muted-foreground text-xs">{t("snippets.hostScopeHelp")}</p>
          {(hosts.length > 0 || deletedIds.length > 0) && (
            <div className="border-border grid max-h-28 gap-1 overflow-y-auto rounded-md border p-2">
              {[...hosts.map(({ id, name }) => ({ id, name })), ...deletedIds.map((id) => ({ id, name: t("snippets.removedHost") }))].map(({ id, name }) => (
                <label key={id} className="flex min-w-0 items-center gap-2">
                  <input type="checkbox" className="accent-primary" checked={draft.hostIds.includes(id)} onChange={(event) => setHost(id, event.target.checked)} />
                  <span className="truncate" title={name}>{name}</span>
                </label>
              ))}
            </div>
          )}
        </fieldset>
        <label className="flex items-center gap-2">
          <input type="checkbox" className="accent-primary" checked={draft.sendEnter} onChange={(event) => setDraft({ ...draft, sendEnter: event.target.checked })} />
          {t("snippets.sendEnter")}
        </label>
        {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>{t("snippets.cancel")}</Button>
          <Button type="submit" disabled={busy || !draft.name.trim() || !draft.command.trim()}>{t("snippets.save")}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

const variableKinds = [
  ["text", "${name}  ${name:default}"],
  ["choice", "${name|first|second}"],
  ["secret", "${*name}"],
] as const;

/** The editor's explanation of the variable syntax. */
function VariableHelp({ id }: { id: string }) {
  const { t } = useTranslation();
  return (
    <details id={id} className="text-muted-foreground -mt-2 text-xs">
      <summary className="hover:text-foreground w-fit cursor-pointer select-none">{t("snippets.variables.title")}</summary>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5">
        {variableKinds.map(([kind, syntax]) => (
          <div key={kind} className="contents">
            <dt><code dir="ltr" className="text-foreground font-mono">{syntax}</code></dt>
            <dd>{t(`snippets.variables.${kind}`)}</dd>
          </div>
        ))}
        {contextVariables.map((name) => (
          <div key={name} className="contents">
            <dt><code dir="ltr" className="text-foreground font-mono">{`\${@${name}}`}</code></dt>
            <dd>{t(`snippets.context.${name}`)}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-2">{t("snippets.variables.context", { fallback: "${@selection:default}" })}</p>
      <p className="mt-1">{t("snippets.variables.escaping", { escape: "\\${name}" })}</p>
    </details>
  );
}

export function DeleteSnippetDialog({ snippet, busy, error, onConfirm, onCancel }: MutationDialogProps & {
  snippet: Snippet;
  onConfirm(): void;
}) {
  const { t } = useTranslation();
  return (
    <DialogContent showCloseButton={false}>
      <DialogHeader>
        <DialogTitle>{t("snippets.deleteTitle", { name: snippet.name })}</DialogTitle>
        <DialogDescription>{t("snippets.deleteDescription")}</DialogDescription>
      </DialogHeader>
      {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
      <DialogFooter>
        <Button variant="outline" onClick={onCancel} disabled={busy}>{t("snippets.cancel")}</Button>
        <Button variant="destructive" onClick={onConfirm} disabled={busy}>{t("snippets.delete")}</Button>
      </DialogFooter>
    </DialogContent>
  );
}

export function SnippetImportDialog({ report, onClose }: { report: SnippetImportReport; onClose(): void }) {
  const { t } = useTranslation();
  return (
    <DialogContent showCloseButton={false} className={dialogClass}>
      <DialogHeader>
        <DialogTitle>{t("snippets.transfer.reportTitle")}</DialogTitle>
        <DialogDescription>{t("snippets.transfer.imported", { count: report.added.length })}</DialogDescription>
      </DialogHeader>
      {report.skipped.length > 0 && (
        <section className="grid min-w-0 gap-1.5">
          <h3 className="text-sm font-medium">{t("snippets.transfer.skipped")}</h3>
          <ul className="text-muted-foreground grid max-h-48 gap-1 overflow-y-auto pl-4 text-sm">
            {report.skipped.map((name, index) => <li key={index} className="list-disc break-all">{name}</li>)}
          </ul>
        </section>
      )}
      <DialogFooter>
        <Button type="button" onClick={onClose}>{t("snippets.transfer.close")}</Button>
      </DialogFooter>
    </DialogContent>
  );
}

const fieldClass = "border-input bg-surface h-9 min-w-0 rounded-md border px-2 font-mono text-sm font-normal outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function SnippetPrompt({ snippet, template, shell, context, onCloseAutoFocus, onRun, onCancel }: {
  snippet: Snippet;
  template: ReturnType<typeof parseSnippet>;
  shell: SnippetShell;
  context: SnippetContext;
  onCloseAutoFocus?(event: Event): void;
  onRun(expansion: { text: string; secrets: SecretRange[] }): void;
  onCancel(): void;
}) {
  const { t } = useTranslation();
  const label = useFieldLabel();
  const fields = template.fields(context);
  const [values, setValues] = useState(() => new Map(fields.map((field) => [
    field.name, field.kind === "choice" ? field.options[0]! : "defaultValue" in field ? field.defaultValue ?? "" : "",
  ])));
  const expanded = template.expand(values, { shell, context });
  const set = (name: string, value: string) => setValues(new Map(values).set(name, value));
  return (
    <DialogContent onCloseAutoFocus={onCloseAutoFocus} showCloseButton={false} className={dialogClass}>
      <DialogHeader>
        <DialogTitle>{t("snippets.runNamed", { name: snippet.name })}</DialogTitle>
        <DialogDescription>{t("snippets.promptDescription")}</DialogDescription>
      </DialogHeader>
      <form className="grid gap-4" onSubmit={(event) => {
        event.preventDefault();
        if ("text" in expanded) onRun(expanded);
      }}>
        {fields.map((field) => (
          <label key={field.name} className="grid gap-1.5 font-medium">
            {label(field.name)}
            {field.kind === "choice" ? (
              <select className={fieldClass} value={values.get(field.name)} onChange={(event) => set(field.name, event.target.value)}>
                {field.options.map((option) => <option key={option} value={option}>{option}</option>)}
              </select>
            ) : (
              <Input
                type={field.kind === "secret" ? "password" : "text"}
                autoComplete="off"
                required={!("defaultValue" in field) || field.defaultValue === undefined}
                spellCheck={false}
                className="font-mono"
                value={values.get(field.name) ?? ""}
                onChange={(event) => set(field.name, event.target.value)}
              />
            )}
          </label>
        ))}
        {"unsafe" in expanded && (
          <p role="alert" className="text-destructive text-sm">{t("snippets.unsafeValue", { name: label(expanded.unsafe[0]!) })}</p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel}>{t("snippets.cancel")}</Button>
          <Button type="submit" disabled={!("text" in expanded)}>{t("snippets.run")}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
