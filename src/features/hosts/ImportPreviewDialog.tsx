import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SegmentedControl } from "@/components/SegmentedControl";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { visibleRows } from "@/features/files/fileList";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import { readCommandError } from "@/lib/ipc/connect";
import type { HostImportSource, ImportCandidate, ImportChoices, ImportFormat, ImportIssue, ImportPreview, NameClash } from "@/lib/ipc/hosts";
import { checkable, defaultSelection, importOutcome, neededJumpHosts } from "./import-preview";
import { formatsWithLayout, layoutOf } from "./import-sources";

const rowHeight = 52;
const overscan = 6;
/** Used until the list is measured (and in tests, where nothing is). */
const fallbackViewport = 288;

/** One line of an issue: where in the source (unless shown on its Host), then what was left out. */
function useIssueText() {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  return (issue: ImportIssue, onHost = false) => {
    const where = onHost ? "" : issue.line !== undefined ? t("hosts.import.line", { line: issue.line }) : issue.entry;
    const what = t(`hosts.import.problems.${issue.problem.kind}`, { ...issue.problem });
    return privacy.text(where ? `${where}: ${what}` : what);
  };
}

function matches(host: ImportCandidate, query: string, addresses: boolean): boolean {
  if (!query) return true;
  const text = [host.name, host.user, ...host.groupPath, addresses ? host.address : ""].join("\n").toLocaleLowerCase();
  return text.includes(query.toLocaleLowerCase());
}

/**
 * The import preview: every Host the source offers with its warnings, checkboxes and the answer
 * for names already used. Nothing is saved until Import.
 */
export function ImportPreviewDialogContent({ preview, source, onCommit, onReadAs, onCancel }: {
  preview: ImportPreview;
  source: HostImportSource["kind"];
  onCommit(choices: ImportChoices): Promise<void>;
  /** Reads the same file or folder again as another source of its layout; resolves once that preview shows. */
  onReadAs?(kind: ImportFormat): Promise<void>;
  onCancel(): void;
}) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const issueText = useIssueText();
  const { hosts } = preview;
  const [selected, setSelected] = useState(() => defaultSelection(hosts));
  const [clash, setClash] = useState<NameClash>("skip");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const needed = useMemo(() => neededJumpHosts(hosts, selected), [hosts, selected]);
  const outcome = useMemo(() => importOutcome(hosts, selected, clash), [hosts, selected, clash]);
  const shown = useMemo(
    () => hosts.filter((host) => matches(host, query.trim(), !privacy.privacyMode)),
    [hosts, query, privacy.privacyMode],
  );
  const shownCheckable = shown.filter((host) => checkable(host) && !needed.has(host.index));
  const allShownChecked = shownCheckable.length > 0 && shownCheckable.every((host) => selected.has(host.index));
  const someShownChecked = shownCheckable.some((host) => selected.has(host.index));
  const takenChecked = hosts.some((host) => host.status === "nameTaken" && selected.has(host.index));
  const checkedCount = hosts.filter((host) => selected.has(host.index) || needed.has(host.index)).length;
  const imports = (host: ImportCandidate) => needed.has(host.index) || selected.has(host.index) &&
    (host.status === "new" || host.status === "nameTaken" && clash === "rename");
  const proxyCommands = hosts.filter((host) => host.proxyCommand && imports(host));
  const dropped = preview.issues.filter((issue) => issue.dropped);
  const omitted = preview.issues.filter((issue) => !issue.dropped);

  const toggle = (index: number) => setSelected((current) => {
    const next = new Set(current);
    if (!next.delete(index)) next.add(index);
    return next;
  });
  const toggleShown = () => setSelected((current) => {
    const next = new Set(current);
    for (const host of shownCheckable) {
      if (allShownChecked) next.delete(host.index);
      else next.add(host.index);
    }
    return next;
  });

  const readAs = async (kind: ImportFormat) => {
    setBusy(true);
    setError(null);
    try {
      await onReadAs!(kind);
    } catch (e) {
      setError(t(`hosts.import.${kind}.error`, { message: readCommandError(e).message }));
    }
    setBusy(false);
  };

  const commit = async () => {
    setBusy(true);
    setError(null);
    try {
      await onCommit({ selected: [...selected].sort((a, b) => a - b), clash });
    } catch (e) {
      setError(t("hosts.import.preview.error", { message: readCommandError(e).message }));
      setBusy(false);
    }
  };

  return (
    <DialogContent
      showCloseButton={false}
      className="flex max-h-[calc(100vh-2rem)] max-w-[calc(100%-2rem)] flex-col p-5 sm:max-w-lg"
      onEscapeKeyDown={(event) => { if (busy) event.preventDefault(); }}
      onPointerDownOutside={(event) => { if (busy) event.preventDefault(); }}
    >
      <DialogHeader>
        <DialogTitle>{t(`hosts.import.${source}.title`)}</DialogTitle>
        <DialogDescription>
          {hosts.length === 0 ? t(`hosts.import.${source}.nothing`) : t("hosts.import.preview.description")}
        </DialogDescription>
      </DialogHeader>
      {onReadAs && source !== "sshConfig" && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-muted-foreground">{t("hosts.import.readAs")}</span>
          <SegmentedControl<ImportFormat>
            label={t("hosts.import.readAs")}
            value={source}
            options={formatsWithLayout(layoutOf(source)).map((kind) => ({ value: kind, label: t(`hosts.import.${kind}.name`) }))}
            onChange={(kind) => { if (!busy && kind !== source) void readAs(kind); }}
          />
        </div>
      )}
      <form
        className="flex min-h-0 flex-col gap-3"
        aria-busy={busy}
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && outcome.imported > 0) void commit();
        }}
      >
        {hosts.length > 0 && (
          <>
            <Input
              type="search"
              className="h-8"
              placeholder={t("hosts.import.preview.filter")}
              aria-label={t("hosts.import.preview.filter")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <div className="flex items-center gap-2 px-2 text-xs">
              <Checkbox
                aria-label={t("hosts.import.preview.checkShown")}
                checked={allShownChecked ? true : someShownChecked ? "indeterminate" : false}
                disabled={shownCheckable.length === 0}
                onCheckedChange={toggleShown}
              />
              <span className="text-muted-foreground tabular-nums">
                {t("hosts.import.preview.checked", { checked: checkedCount, total: hosts.length })}
              </span>
            </div>
            <CandidateList
              hosts={shown}
              selected={selected}
              needed={needed}
              onToggle={toggle}
              issueText={issueText}
            />
          </>
        )}
        {takenChecked && (
          <section className="flex flex-col gap-1.5">
            <SegmentedControl<NameClash>
              label={t("hosts.import.preview.clash")}
              value={clash}
              options={[
                { value: "skip", label: t("hosts.import.preview.skip") },
                { value: "rename", label: t("hosts.import.preview.rename") },
              ]}
              onChange={setClash}
            />
            <p className="text-muted-foreground text-xs">
              {t(clash === "skip" ? "hosts.import.preview.skipHint" : "hosts.import.preview.renameHint")}
            </p>
          </section>
        )}
        {proxyCommands.length > 0 && (
          <section className="grid gap-1">
            <h3 className="text-muted-foreground text-xs font-medium">{t("hosts.import.proxyCommands")}</h3>
            <p className="text-xs">{t("hosts.import.proxyCommandHint")}</p>
            <ul className="grid max-h-32 gap-1 overflow-y-auto text-xs">
              {proxyCommands.map((host) => (
                <li key={host.index} className="grid gap-0.5">
                  <span className="font-medium break-all">{privacy.text(host.name, [host.address])}</span>
                  <code className="font-mono break-all whitespace-pre-wrap">{privacy.text(host.proxyCommand!, [host.address])}</code>
                </li>
              ))}
            </ul>
          </section>
        )}
        <IssueSection heading={t("hosts.import.failed")} issues={dropped} issueText={issueText} />
        <IssueSection heading={t("hosts.import.preview.omitted")} issues={omitted} issueText={issueText} />
        {hosts.length > 0 && (
          <p role="status" className="text-xs tabular-nums">
            {t("hosts.import.preview.outcome", { imported: outcome.imported, skipped: outcome.skipped })}
          </p>
        )}
        {error && <p role="alert" className="text-destructive text-xs">{error}</p>}
        <DialogFooter>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onCancel}>
            {t("hosts.cancel")}
          </Button>
          <Button type="submit" size="sm" disabled={busy || outcome.imported === 0}>
            {t("hosts.import.preview.submit")}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

function CandidateList({ hosts, selected, needed, onToggle, issueText }: {
  hosts: ImportCandidate[];
  selected: ReadonlySet<number>;
  needed: ReadonlyMap<number, string>;
  onToggle(index: number): void;
  issueText(issue: ImportIssue, onHost?: boolean): string;
}) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const scroller = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(0);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const measure = () => setViewport(element.clientHeight);
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, []);
  const { start, end } = visibleRows({
    scrollTop, viewport: viewport || fallbackViewport, rowHeight, count: hosts.length, overscan,
  });

  const notes = (host: ImportCandidate): string[] => {
    const list: string[] = [];
    if (host.status !== "new") list.push(t(`hosts.import.preview.status.${host.status}`));
    const neededBy = needed.get(host.index);
    if (neededBy !== undefined) list.push(t("hosts.import.preview.neededBy", { name: privacy.text(neededBy) }));
    if (host.groupPath.length > 0) list.push(t("hosts.import.preview.group", { path: host.groupPath.join(" / ") }));
    if (host.jumpHost) list.push(t("hosts.import.preview.jumpHost", { name: privacy.text(host.jumpHost) }));
    if (host.forwards > 0) list.push(t("hosts.import.preview.forwards", { count: host.forwards }));
    if (host.proxyCommand) list.push(t("hosts.import.preview.proxyCommand"));
    list.push(...host.issues.map((issue) => issueText(issue, true)));
    return list;
  };

  if (hosts.length === 0) {
    return <p role="status" className="text-muted-foreground px-2 text-xs">{t("hosts.import.preview.noMatch")}</p>;
  }
  return (
    <div
      ref={scroller}
      role="group"
      aria-label={t("hosts.import.preview.list")}
      className="max-h-72 min-h-0 overflow-y-auto rounded-md border"
      onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
    >
      <ul className="relative" style={{ height: hosts.length * rowHeight }}>
        {hosts.slice(start, end).map((host, offset) => {
          const id = `host-import-${host.index}`;
          const required = needed.has(host.index);
          const lines = notes(host);
          const summary = lines.join(" · ");
          return (
            <li
              key={host.index}
              className="absolute inset-x-0 flex items-start gap-2 px-2 py-1.5"
              style={{ top: (start + offset) * rowHeight, height: rowHeight }}
            >
              <Checkbox
                id={id}
                className="mt-0.5"
                aria-label={privacy.text(host.name, [host.address])}
                aria-describedby={`${id}-notes`}
                checked={required || selected.has(host.index)}
                disabled={!checkable(host) || required}
                onCheckedChange={() => onToggle(host.index)}
              />
              <div className="grid min-w-0 flex-1 gap-0.5">
                <label htmlFor={id} className="flex min-w-0 items-baseline gap-2 text-xs">
                  <span className="truncate font-medium">{privacy.text(host.name, [host.address])}</span>
                  <span className="text-muted-foreground truncate font-mono">{privacy.target(host)}</span>
                </label>
                <p id={`${id}-notes`} className="text-muted-foreground truncate text-xs" title={summary}>
                  {summary}
                </p>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function IssueSection({ heading, issues, issueText }: {
  heading: string;
  issues: ImportIssue[];
  issueText(issue: ImportIssue): string;
}) {
  if (issues.length === 0) return null;
  return (
    <details className="text-xs">
      <summary className="text-muted-foreground cursor-default font-medium">
        {heading} ({issues.length})
      </summary>
      <ul className="mt-1 grid max-h-32 gap-1 overflow-y-auto">
        {issues.map((issue, i) => <li key={i}>{issueText(issue)}</li>)}
      </ul>
    </details>
  );
}
