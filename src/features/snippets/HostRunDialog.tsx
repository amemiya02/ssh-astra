import { Copy } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import { SegmentedControl } from "@/components/SegmentedControl";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ConnectPromptDialog } from "@/features/connect/ConnectPromptDialog";
import { hostTagNames } from "@/features/hosts/host-tags";
import { useHosts } from "@/features/hosts/hostsStore";
import { searchTree } from "@/features/hosts/hostTree";
import { dangersToConfirm, type DangerousCommand } from "@/features/terminal/dangerous-commands";
import { DangerousCommandsQuestion } from "@/features/terminal/DangerousCommands";
import { terminalSetting } from "@/features/terminal/terminal-prefs";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import { refusal, type CommandError, type ConnectPrompt, type PromptAnswer } from "@/lib/ipc/connect";
import * as hostRunIpc from "@/lib/ipc/host-run";
import { maxConcurrentHosts, maxHostRunTimeoutSeconds } from "@/lib/ipc/host-run";
import type { Group, GroupId, Host, HostId } from "@/lib/ipc/hosts";
import type { Snippet } from "@/lib/ipc/snippets";
import { readClipboardText, writeClipboardText } from "@/lib/ipc/system";
import { getSetting } from "@/lib/storage";
import { cn } from "@/lib/utils";
import { SnippetPrompt } from "./SnippetDialogs";
import {
  applyHostRunMessage, hostRunOutput, hostRunReport, hostRunRows, hostRunSummary, hostRunTargets, hostRunTemplate,
  type HostRunExpansion, type HostRunRow, type HostRunScope,
} from "./host-run";
import { maskSecrets, snippetDate, type SnippetContext } from "./snippet-template";

/** What the dialog calls; a fake in tests. */
export interface HostRunApi {
  runOnHosts: typeof hostRunIpc.runOnHosts;
  stopHostRun: typeof hostRunIpc.stopHostRun;
  writeClipboardText(text: string): Promise<void>;
}

const defaultApi: HostRunApi = {
  runOnHosts: (...args) => hostRunIpc.runOnHosts(...args),
  stopHostRun: (runId) => hostRunIpc.stopHostRun(runId),
  writeClipboardText: (text) => writeClipboardText(text),
};

const defaultTimeoutSeconds = 60;
const dialogClass = "max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-140";
const fieldClass = "border-input bg-surface h-9 min-w-0 rounded-md border px-2 text-sm font-normal outline-none focus-visible:ring-2 focus-visible:ring-ring";

type ScopeKind = HostRunScope["kind"];
type Question = { prompt: ConnectPrompt; resolve(answer: PromptAnswer): void };
type Template = ReturnType<typeof hostRunTemplate>;
type Stage =
  | { kind: "choose" }
  | { kind: "values"; hosts: Host[]; template: Template; context: SnippetContext }
  | { kind: "dangers"; hosts: Host[]; expansion: HostRunExpansion; dangers: DangerousCommand[] }
  | { kind: "results"; runId: string; rows: HostRunRow[]; running: boolean; error?: string };

/** Each Group with its path, outermost first ("Prod / Web"), in Host list order. */
function groupPaths(groups: readonly Group[]): { id: GroupId; path: string }[] {
  const byId = new Map(groups.map((group) => [group.id, group]));
  const path = (group: Group): string[] => {
    const parent = group.parentId ? byId.get(group.parentId) : undefined;
    return parent && parent !== group ? [...path(parent), group.name] : [group.name];
  };
  return groups.map((group) => ({ id: group.id, path: path(group).join(" / ") }));
}

/**
 * Sends a single-step Snippet to several Hosts without a Terminal: choose the Hosts (checked, a
 * Group or a Tag), fill its variables once, confirm any dangerous command (always, as it goes to
 * every Host), then follow each Host's output, exit code or failure. Closing stops the run.
 */
export function HostRunDialog({ snippet, onClose, api = defaultApi }: {
  snippet: Snippet;
  onClose(): void;
  api?: HostRunApi;
}) {
  const [stage, setStage] = useState<Stage>({ kind: "choose" });
  const [timeout, setTimeoutText] = useState(String(defaultTimeoutSeconds));
  /** Connect questions from the run, answered one at a time; the first is shown. */
  const questions = useRef<Question[]>([]);
  const [question, setQuestion] = useState<Question | undefined>();
  const runId = useRef<string | null>(null);

  const ask = useCallback((prompt: ConnectPrompt) => new Promise<PromptAnswer>((resolve) => {
    questions.current = [...questions.current, { prompt, resolve }];
    setQuestion(questions.current[0]);
  }), []);

  const answer = useCallback((reply: PromptAnswer) => {
    const [first, ...rest] = questions.current;
    questions.current = rest;
    first?.resolve(reply);
    setQuestion(rest[0]);
  }, []);

  const stop = useCallback(() => {
    if (runId.current) void api.stopHostRun(runId.current);
    for (const { prompt, resolve } of questions.current) resolve(refusal(prompt));
    questions.current = [];
    setQuestion(undefined);
  }, [api]);

  // Closing (or unmounting) mid-run stops it, so no connect waits on a question nobody sees.
  useEffect(() => () => stop(), [stop]);

  const start = useCallback((hosts: Host[], expansion: HostRunExpansion) => {
    const id = crypto.randomUUID();
    runId.current = id;
    setStage({ kind: "results", runId: id, rows: hostRunRows(hosts), running: true });
    const update = (change: (stage: Extract<Stage, { kind: "results" }>) => Stage) =>
      setStage((current) => current.kind === "results" && current.runId === id ? change(current) : current);
    const seconds = Number(timeout);
    api.runOnHosts(
      { runId: id, targets: expansion.runs.map(({ hostId, text }) => ({ hostId, command: text })), timeoutSeconds: seconds },
      (message) => update((current) => ({ ...current, rows: applyHostRunMessage(current.rows, message) })),
      ask,
    ).then(
      () => update((current) => ({ ...current, running: false })),
      (error: unknown) => update((current) => ({ ...current, running: false, error: (error as CommandError).message ?? String(error) })),
    ).finally(() => {
      if (runId.current === id) runId.current = null;
    });
  }, [api, ask, timeout]);

  const review = useCallback((hosts: Host[], expansion: HostRunExpansion) => {
    const dangers = dangersToConfirm(expansion.text, {
      recipients: hosts.length,
      confirm: getSetting(terminalSetting).confirmDangerousCommands,
    });
    if (dangers.length > 0) setStage({ kind: "dangers", hosts, expansion, dangers });
    else start(hosts, expansion);
  }, [start]);

  const [unsafe, setUnsafe] = useState<string | null>(null);
  const proceed = useCallback((hosts: Host[], template: Template, context: SnippetContext) => {
    if (template.fields(context).length > 0) {
      setStage({ kind: "values", hosts, template, context });
      return;
    }
    const expanded = template.expand(new Map(), { shell: "unknown", context });
    if ("runs" in expanded) review(hosts, expanded);
    else if ("unsafe" in expanded) setUnsafe(expanded.unsafe[0]!);
  }, [review]);

  const choose = (hosts: Host[]) => {
    setUnsafe(null);
    const template = hostRunTemplate(snippet.command, hosts);
    const context: SnippetContext = snippetDate(new Date());
    // The clipboard is read only for a Snippet that uses it.
    if (!template.uses("clipboard")) proceed(hosts, template, context);
    else void readClipboardText().catch(() => "").then((clipboard) => proceed(hosts, template, { ...context, clipboard }));
  };

  const close = () => {
    stop();
    onClose();
  };
  const masked = stage.kind === "dangers" ? maskSecrets(stage.expansion.text, stage.expansion.secrets, stage.dangers) : null;
  return (
    <>
      <Dialog open onOpenChange={(open) => !open && close()}>
        {stage.kind === "choose" && (
          <ChooseHosts snippet={snippet} timeout={timeout} onTimeout={setTimeoutText} unsafe={unsafe} onCancel={close} onRun={choose} />
        )}
        {stage.kind === "values" && (
          <SnippetPrompt snippet={snippet} template={stage.template} shell="unknown" context={stage.context}
            onCancel={() => setStage({ kind: "choose" })}
            onRun={(expansion) => review(stage.hosts, expansion)} />
        )}
        {stage.kind === "dangers" && masked && (
          <DialogContent showCloseButton={false} className={dialogClass}>
            <DangerousCommandsQuestion text={masked.text} dangers={masked.dangers} recipients={stage.hosts.length} recipientsAre="hosts"
              onBack={() => setStage({ kind: "choose" })}
              onSend={() => start(stage.hosts, stage.expansion)} />
          </DialogContent>
        )}
        {stage.kind === "results" && (
          <Results snippet={snippet} stage={stage} timeoutSeconds={Number(timeout)} api={api} onStop={stop} onClose={close} />
        )}
      </Dialog>
      {question && (
        <ConnectPromptDialog prompt={question.prompt} open onAnswer={answer} />
      )}
    </>
  );
}

function ChooseHosts({ snippet, timeout, onTimeout, unsafe, onCancel, onRun }: {
  snippet: Snippet;
  timeout: string;
  onTimeout(value: string): void;
  /** The variable whose value cannot be put into a command. */
  unsafe: string | null;
  onCancel(): void;
  onRun(hosts: Host[]): void;
}) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const tree = useHosts((state) => state.tree);
  const [kind, setKind] = useState<ScopeKind>("hosts");
  const [checked, setChecked] = useState<ReadonlySet<HostId>>(new Set());
  const [query, setQuery] = useState("");
  const groups = useMemo(() => groupPaths(tree.groups), [tree.groups]);
  const tags = useMemo(() => hostTagNames(tree.hosts), [tree.hosts]);
  const [groupId, setGroupId] = useState<GroupId | undefined>(groups[0]?.id);
  const [tag, setTag] = useState<string | undefined>(tags[0]);

  const scope: HostRunScope | undefined = kind === "hosts" ? { kind, ids: [...checked] }
    : kind === "group" ? groupId === undefined ? undefined : { kind, groupId }
    : tag === undefined ? undefined : { kind, tag };
  const targets = scope ? hostRunTargets(tree, scope, snippet) : [];
  const choosable = hostRunTargets(tree, { kind: "hosts", ids: tree.hosts.map((host) => host.id) }, snippet);
  const shown = useMemo(() => {
    if (!query.trim()) return choosable;
    const matching = new Set(searchTree({ groups: [], hosts: choosable }, query).flatMap(function hosts(node): HostId[] {
      return node.kind === "host" ? [node.host.id] : node.children.flatMap(hosts);
    }));
    return choosable.filter((host) => matching.has(host.id));
  }, [choosable, query]);
  const seconds = Number(timeout);
  const timeoutValid = Number.isInteger(seconds) && seconds >= 1 && seconds <= maxHostRunTimeoutSeconds;
  const toggle = (id: HostId, on: boolean) => {
    const next = new Set(checked);
    if (on) next.add(id);
    else next.delete(id);
    setChecked(next);
  };

  return (
    <DialogContent showCloseButton={false} className={dialogClass}>
      <DialogHeader>
        <DialogTitle>{t("snippets.hostRun.title", { name: snippet.name })}</DialogTitle>
        <DialogDescription>{t("snippets.hostRun.description", { count: maxConcurrentHosts })}</DialogDescription>
      </DialogHeader>
      <form className="grid gap-4" onSubmit={(event) => {
        event.preventDefault();
        if (targets.length > 0 && timeoutValid) onRun(targets);
      }}>
        <SegmentedControl<ScopeKind> label={t("snippets.hostRun.scope")} value={kind} onChange={setKind} className="justify-self-start" options={[
          { value: "hosts", label: t("snippets.hostRun.scopes.hosts") },
          { value: "group", label: t("snippets.hostRun.scopes.group") },
          { value: "tag", label: t("snippets.hostRun.scopes.tag") },
        ]} />
        {kind === "hosts" && (
          <div className="grid gap-2">
            <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("snippets.hostRun.filter")}
              aria-label={t("snippets.hostRun.filter")} autoCapitalize="off" autoCorrect="off" spellCheck={false} />
            <ul className="border-border grid max-h-64 gap-0.5 overflow-y-auto rounded-lg border p-1">
              {shown.length === 0 && <li className="text-muted-foreground px-2 py-1.5 text-xs">{t("snippets.hostRun.noHosts")}</li>}
              {shown.map((host) => {
                const name = privacy.hostName(host);
                return (
                  <li key={host.id}>
                    <label className="hover:bg-accent flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5">
                      <Checkbox aria-label={name} checked={checked.has(host.id)} onCheckedChange={(on) => toggle(host.id, on === true)} />
                      <span className="min-w-0 truncate font-medium">{name}</span>
                      <span className="text-muted-foreground ml-auto truncate font-mono text-xs">{privacy.target(host)}</span>
                    </label>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {kind === "group" && (
          <label className="grid gap-1.5 font-medium">
            {t("snippets.hostRun.scopes.group")}
            {groups.length === 0 ? <span className="text-muted-foreground text-xs font-normal">{t("snippets.hostRun.noGroups")}</span> : (
              <select className={fieldClass} value={groupId} onChange={(event) => setGroupId(event.target.value)}>
                {groups.map(({ id, path }) => <option key={id} value={id}>{path}</option>)}
              </select>
            )}
          </label>
        )}
        {kind === "tag" && (
          <label className="grid gap-1.5 font-medium">
            {t("snippets.hostRun.scopes.tag")}
            {tags.length === 0 ? <span className="text-muted-foreground text-xs font-normal">{t("snippets.hostRun.noTags")}</span> : (
              <select className={fieldClass} value={tag} onChange={(event) => setTag(event.target.value)}>
                {tags.map((name) => <option key={name} value={name}>{name}</option>)}
              </select>
            )}
          </label>
        )}
        {kind !== "hosts" && scope && (
          <p className="text-muted-foreground text-xs">
            {targets.length === 0 ? t("snippets.hostRun.noHosts") : targets.map((host) => privacy.hostName(host)).join(", ")}
          </p>
        )}
        <label className="grid gap-1.5 font-medium">
          {t("snippets.hostRun.timeout")}
          <Input type="number" min={1} max={maxHostRunTimeoutSeconds} step={1} className="w-28" value={timeout}
            aria-invalid={!timeoutValid} onChange={(event) => onTimeout(event.target.value)} />
        </label>
        {unsafe && <p role="alert" className="text-destructive text-sm">{t("snippets.unsafeValue", { name: unsafe })}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel}>{t("snippets.cancel")}</Button>
          <Button type="submit" disabled={targets.length === 0 || !timeoutValid}>
            {t("snippets.hostRun.run", { count: targets.length })}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

function useRowStatus(timeoutSeconds: number) {
  const { t } = useTranslation();
  return useCallback((row: HostRunRow): string => {
    switch (row.state) {
      case "waiting":
      case "connecting":
      case "running":
        return t(`snippets.hostRun.states.${row.state}`);
      case "finished":
        return t("snippets.hostRun.exitCode", { code: row.exitCode });
      case "failed":
        switch (row.error.kind) {
          case "stopped": return t("snippets.hostRun.failures.stopped");
          case "cancelled": return t("snippets.hostRun.failures.cancelled");
          case "commandTimedOut": return t("snippets.hostRun.failures.timedOut", { count: timeoutSeconds });
          case "outputLimit": return t("snippets.hostRun.failures.outputLimit");
          default: return row.error.message;
        }
    }
  }, [t, timeoutSeconds]);
}

function Results({ snippet, stage, timeoutSeconds, api, onStop, onClose }: {
  snippet: Snippet;
  stage: Extract<Stage, { kind: "results" }>;
  timeoutSeconds: number;
  api: HostRunApi;
  onStop(): void;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const status = useRowStatus(timeoutSeconds);
  const { rows, running } = stage;
  const summary = hostRunSummary(rows);
  // The clipboard gets the real names and addresses, as every copy does.
  const heading = (row: HostRunRow) => `${row.host.name} (${row.host.user ? `${row.host.user}@` : ""}${row.host.address}:${row.host.port}) · ${status(row)}`;
  const finished = (row: HostRunRow) => row.state === "finished" || row.state === "failed";
  return (
    <DialogContent showCloseButton={false} className={dialogClass}>
      <DialogHeader>
        <DialogTitle>{t("snippets.hostRun.resultsTitle", { name: snippet.name, count: rows.length })}</DialogTitle>
        <DialogDescription role="status">
          {running
            ? t("snippets.hostRun.progress", { done: summary.done, total: summary.total })
            : t("snippets.hostRun.summary", { succeeded: summary.succeeded, total: summary.total })}
        </DialogDescription>
      </DialogHeader>
      {stage.error && <p role="alert" className="text-destructive text-sm">{privacy.text(stage.error)}</p>}
      <ul className="grid gap-2">
        {rows.map((row) => {
          const output = hostRunOutput(row);
          const name = privacy.hostName(row.host);
          const failed = row.state === "failed" || (row.state === "finished" && row.exitCode !== 0);
          return (
            <li key={row.host.id} className="border-border grid min-w-0 gap-1.5 rounded-lg border p-2">
              <div className="flex min-w-0 items-center gap-2">
                <span aria-hidden className={cn("size-2 shrink-0 rounded-full",
                  !finished(row) ? "bg-muted-foreground/40" : failed ? "bg-destructive" : "bg-success")} />
                <span className="min-w-0 truncate font-medium">{name}</span>
                <span className="text-muted-foreground min-w-0 truncate font-mono text-xs">{privacy.target(row.host)}</span>
                <span className={cn("ml-auto min-w-0 truncate text-xs", failed ? "text-destructive" : "text-muted-foreground")}
                  title={privacy.text(status(row))}>
                  {privacy.text(status(row))}
                </span>
                <IconButton label={t("snippets.hostRun.copyOne", { name })} disabled={!finished(row)}
                  onClick={() => void api.writeClipboardText(hostRunReport([row], heading))}>
                  <Copy />
                </IconButton>
              </div>
              {output && (
                <pre className="bg-muted max-h-48 overflow-auto rounded-md px-2 py-1.5 font-mono text-xs whitespace-pre-wrap">
                  {privacy.text(output)}
                </pre>
              )}
            </li>
          );
        })}
      </ul>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={summary.done === 0}
          onClick={() => void api.writeClipboardText(hostRunReport(rows.filter(finished), heading))}>
          {t("snippets.hostRun.copyAll")}
        </Button>
        {running
          ? <Button type="button" variant="outline" onClick={onStop}>{t("snippets.hostRun.stop")}</Button>
          : <Button type="button" onClick={onClose}>{t("snippets.transfer.close")}</Button>}
      </DialogFooter>
    </DialogContent>
  );
}
