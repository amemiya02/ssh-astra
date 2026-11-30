import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import { Button } from "@/components/ui/button";
import {
  DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { Host, HostId } from "@/lib/ipc/hosts";
import {
  MAX_STEP_TIMEOUT_SECONDS, snippetKeys,
  type AskAnswer, type Snippet, type SnippetDraft, type SnippetImportReport, type SnippetKey, type SnippetStep,
} from "@/lib/ipc/snippets";
import type { SnippetShell } from "./snippet-escape";
import { useFieldLabel } from "./snippet-field-label";
import { collapseSteps, newStep, stepComplete } from "./snippet-steps";
import { contextVariables, type SecretRange, type SnippetContext, type SnippetField } from "./snippet-template";

const newSnippet: SnippetDraft = { name: "", command: "", group: null, hostIds: [], sendEnter: true, steps: [] };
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
    const { name, command, group, hostIds, sendEnter, steps = [] } = snippet;
    return { name, command, group, hostIds, sendEnter, steps };
  });
  const steps = draft.steps ?? [];
  const multiStep = steps.length > 0;
  const complete = draft.name.trim() !== "" && (multiStep ? steps.every(stepComplete) : draft.command.trim() !== "");
  /** Changes the steps; one text step left turns back into a plain command. */
  const setSteps = (next: SnippetStep[]) => setDraft(collapseSteps({ ...draft, steps: next }));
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
        if (!busy && complete) onSave(collapseSteps(draft));
      }}>
        <label className="grid gap-1.5 font-medium">
          {t("snippets.name")}
          <Input required value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
        </label>
        {multiStep ? <StepList steps={steps} syntaxId={syntaxId} onChange={setSteps} /> : (
          <label className="grid gap-1.5 font-medium">
            {t("snippets.command")}
            <textarea
              required
              spellCheck={false}
              rows={5}
              aria-describedby={syntaxId}
              className={textareaClass}
              value={draft.command}
              onChange={(event) => setDraft({ ...draft, command: event.target.value })}
            />
          </label>
        )}
        {!multiStep && (
          <label className="-mt-2 flex items-center gap-2">
            <input type="checkbox" className="accent-primary" checked={draft.sendEnter} onChange={(event) => setDraft({ ...draft, sendEnter: event.target.checked })} />
            {t("snippets.sendEnter")}
          </label>
        )}
        <div className="-mt-2 grid gap-1.5">
          <Button type="button" variant="outline" size="sm" className="w-fit" onClick={() => setSteps([
            ...(multiStep ? steps : [{ type: "text" as const, text: draft.command, enter: draft.sendEnter }]),
            newStep.text,
          ])}>
            <Plus />{t("snippets.steps.add")}
          </Button>
          {multiStep && <p className="text-muted-foreground text-xs">{t("snippets.steps.oneTerminal")}</p>}
        </div>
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
        {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>{t("snippets.cancel")}</Button>
          <Button type="submit" disabled={busy || !complete}>{t("snippets.save")}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

const textareaClass = "border-input bg-background focus-visible:ring-ring min-w-0 resize-y rounded-md border px-3 py-2 font-mono text-sm font-normal outline-none focus-visible:ring-1";
const stepTypes = ["text", "key", "waitOutput", "waitCommand", "ask"] as const satisfies readonly SnippetStep["type"][];
const askAnswers = ["none", "text", "secret"] as const satisfies readonly AskAnswer[];

/** A multi-step Snippet's steps, each with its type, its fields, and buttons to move or remove it. */
function StepList({ steps, syntaxId, onChange }: { steps: readonly SnippetStep[]; syntaxId: string; onChange(steps: SnippetStep[]): void }) {
  const { t } = useTranslation();
  const set = (index: number, step: SnippetStep) => onChange(steps.map((current, at) => at === index ? step : current));
  const move = (index: number, by: -1 | 1) => {
    const next = [...steps];
    [next[index], next[index + by]] = [next[index + by]!, next[index]!];
    onChange(next);
  };
  return (
    <fieldset className="grid min-w-0 gap-2">
      <legend className="mb-1.5 font-medium">{t("snippets.steps.title")}</legend>
      <ol className="grid gap-2">
        {steps.map((step, index) => {
          const number = index + 1;
          const label = (key: StepFieldLabel) => t(`snippets.steps.fields.${key}`, { step: number });
          return (
            <li key={index} className="border-border grid min-w-0 gap-2 rounded-md border p-2">
              <div className="flex min-w-0 items-center gap-1">
                <span className="text-muted-foreground w-5 shrink-0 text-xs tabular-nums">{number}</span>
                <select aria-label={label("type")} className={selectClass} value={step.type}
                  onChange={(event) => set(index, newStep[event.target.value as SnippetStep["type"]])}>
                  {stepTypes.map((type) => <option key={type} value={type}>{t(`snippets.steps.types.${type}`)}</option>)}
                </select>
                <span className="flex-1" />
                <IconButton type="button" label={label("moveUp")} disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp /></IconButton>
                <IconButton type="button" label={label("moveDown")} disabled={index === steps.length - 1} onClick={() => move(index, 1)}><ArrowDown /></IconButton>
                <IconButton type="button" label={label("remove")} disabled={steps.length === 1} onClick={() => onChange(steps.filter((_, at) => at !== index))}>
                  <Trash2 />
                </IconButton>
              </div>
              <StepFields step={step} label={label} syntaxId={syntaxId} onChange={(changed) => set(index, changed)} />
            </li>
          );
        })}
      </ol>
    </fieldset>
  );
}

type StepFieldLabel = "type" | "moveUp" | "moveDown" | "remove" | "text" | "key" | "waitText" | "timeout" | "question" | "answer";

function StepFields({ step, label, syntaxId, onChange }: {
  step: SnippetStep;
  label(key: StepFieldLabel): string;
  syntaxId: string;
  onChange(step: SnippetStep): void;
}) {
  const { t } = useTranslation();
  const timeout = "timeoutSeconds" in step && (
    <label className="flex items-center gap-2 text-xs">
      {t("snippets.steps.timeout")}
      <Input type="number" min={1} max={MAX_STEP_TIMEOUT_SECONDS} step={1} aria-label={label("timeout")} className="h-8 w-24"
        value={Number.isNaN(step.timeoutSeconds) ? "" : step.timeoutSeconds}
        onChange={(event) => onChange({ ...step, timeoutSeconds: event.target.value === "" ? NaN : Number(event.target.value) })} />
    </label>
  );
  switch (step.type) {
    case "text":
      return (
        <>
          <textarea aria-label={label("text")} aria-describedby={syntaxId} spellCheck={false} rows={2} className={textareaClass}
            value={step.text} onChange={(event) => onChange({ ...step, text: event.target.value })} />
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" className="accent-primary" checked={step.enter} onChange={(event) => onChange({ ...step, enter: event.target.checked })} />
            {t("snippets.sendEnter")}
          </label>
        </>
      );
    case "key":
      return (
        <select aria-label={label("key")} className={selectClass} value={step.key}
          onChange={(event) => onChange({ ...step, key: event.target.value as SnippetKey })}>
          {snippetKeys.map((key) => <option key={key} value={key}>{t(`snippets.steps.keys.${key}`)}</option>)}
        </select>
      );
    case "waitOutput":
      return (
        <>
          <Input aria-label={label("waitText")} placeholder={t("snippets.steps.waitTextPlaceholder")} spellCheck={false} className="font-mono"
            value={step.text} onChange={(event) => onChange({ ...step, text: event.target.value })} />
          {timeout}
        </>
      );
    case "waitCommand":
      return (
        <>
          <p className="text-muted-foreground text-xs">{t("snippets.steps.waitCommandHelp")}</p>
          {timeout}
        </>
      );
    case "ask":
      return (
        <>
          <Input aria-label={label("question")} placeholder={t("snippets.steps.questionPlaceholder")}
            value={step.question} onChange={(event) => onChange({ ...step, question: event.target.value })} />
          <select aria-label={label("answer")} className={selectClass} value={step.answer}
            onChange={(event) => onChange({ ...step, answer: event.target.value as AskAnswer })}>
            {askAnswers.map((answer) => <option key={answer} value={answer}>{t(`snippets.steps.answers.${answer}`)}</option>)}
          </select>
        </>
      );
  }
}

const variableKinds = [
  ["text", "${name}  ${name:default}"],
  ["choice", "${name|first|second}"],
  ["asTyped", "${=name}"],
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

const selectClass = "border-input bg-background h-8 min-w-0 rounded-md border px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring";
const fieldClass = "border-input bg-surface h-9 min-w-0 rounded-md border px-2 font-mono text-sm font-normal outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** A template to fill in: a plain Snippet's (`parseSnippet`) or every step's (`parseSteps`). */
interface FillableTemplate<E> {
  fields(context: SnippetContext): SnippetField[];
  expand(values: ReadonlyMap<string, string>, options: { shell: SnippetShell; context: SnippetContext }): E | { missing: string[] } | { unsafe: string[] };
}

export function SnippetPrompt<E extends { text: string; secrets: SecretRange[] }>({ snippet, template, shell, context, onCloseAutoFocus, onRun, onCancel }: {
  snippet: Snippet;
  template: FillableTemplate<E>;
  shell: SnippetShell;
  context: SnippetContext;
  onCloseAutoFocus?(event: Event): void;
  onRun(expansion: E): void;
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
