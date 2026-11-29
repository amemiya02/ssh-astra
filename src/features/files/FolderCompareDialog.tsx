import { LoaderCircle } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import { readCommandError, type CommandError } from "@/lib/ipc/connect";
import type { FileStat, FolderComparison, FolderEntry } from "@/lib/ipc/files";
import type { SyncReport } from "@/lib/ipc/transfers";
import { cn } from "@/lib/utils";
import { errorText } from "./fileErrors";
import { formatSize, visibleRows } from "./fileList";
import {
  categoryCounts, categoryOf, defaultCategories, folderCategories, shownFolderEntries, syncable, syncCounts, syncDeletes, syncDirections,
  type FolderCategory, type SyncDirection,
} from "./folder-compare";

/** Every row is this tall, so only the rows in view are drawn (a folder may hold 10,000+ entries). */
const rowHeight = 24;
const overscan = 20;

type CompareState =
  | { state: "running"; compared: number }
  | { state: "ready"; result: FolderComparison }
  | { state: "failed"; error: CommandError }
  | { state: "cancelled" };

/** What the dialog compares: the local folder shown, the remote folder shown, and how to compare them. */
export interface FolderPair {
  localPath: string;
  remotePath: string;
  hostName: string;
  compare(signal: AbortSignal, onProgress: (compared: number) => void): Promise<FolderComparison | null>;
  /** Syncs the checked entries of a comparison; deletes only with `deletes`, after the user confirmed them. */
  sync?(entries: FolderEntry[], direction: SyncDirection, deletes: boolean): Promise<SyncReport>;
}

const categoryClass: Record<FolderCategory, string> = {
  localOnly: "text-primary",
  remoteOnly: "text-primary",
  different: "text-warning",
  same: "text-muted-foreground",
};

/**
 * The difference list of a local folder and a remote folder. It compares when it opens; closing
 * it or Cancel stops a comparison still running. Checked entries sync one way or both ways
 * (`pair.sync`); deletes are off until asked for and confirmed with their count.
 */
export function FolderCompareDialog({ pair, onClose }: { pair: FolderPair | null; onClose(): void }) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const [run, setRun] = useState(0);
  /** One comparison: a new pair or Compare again starts another. */
  const attempt = useMemo(() => ({ pair, run }), [pair, run]);
  const [result, setResult] = useState<{ for: typeof attempt; state: CompareState } | null>(null);
  const [shown, setShown] = useState<ReadonlySet<FolderCategory>>(defaultCategories);
  const abort = useRef<AbortController | null>(null);

  useEffect(() => {
    const { pair } = attempt;
    if (!pair) return;
    const controller = new AbortController();
    abort.current = controller;
    const report = (state: CompareState) => setResult({ for: attempt, state });
    pair.compare(controller.signal, (compared) => {
      if (!controller.signal.aborted) report({ state: "running", compared });
    }).then((outcome) => {
      if (!controller.signal.aborted) report(outcome ? { state: "ready", result: outcome } : { state: "cancelled" });
    }, (error: unknown) => {
      if (!controller.signal.aborted) report({ state: "failed", error: readCommandError(error) });
    });
    return () => controller.abort();
  }, [attempt]);

  const state: CompareState = result?.for === attempt ? result.state : { state: "running", compared: 0 };
  const cancel = () => {
    abort.current?.abort();
    setResult({ for: attempt, state: { state: "cancelled" } });
  };
  const again = () => setRun((n) => n + 1);

  return (
    <Dialog open={pair !== null} onOpenChange={(open) => !open && onClose()}>
      {pair && (
        <DialogContent aria-busy={state.state === "running"}
          className="flex h-[min(48rem,calc(100vh-4rem))] max-w-[calc(100%-2rem)] flex-col gap-3 sm:max-w-[min(72rem,calc(100vw-4rem))]">
          <DialogHeader>
            <DialogTitle>{t("files.folderCompare.title")}</DialogTitle>
            <DialogDescription className="text-xs">{t("files.folderCompare.description")}</DialogDescription>
          </DialogHeader>
          <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 text-xs">
            <dt className="font-medium">{t("files.compare.local")}</dt>
            <dd className="text-muted-foreground truncate font-mono" title={pair.localPath}>{pair.localPath}</dd>
            <dt className="font-medium">{pair.hostName}</dt>
            <dd className="text-muted-foreground truncate font-mono">{privacy.text(pair.remotePath)}</dd>
          </dl>
          <Body state={state} shown={shown} onShownChange={setShown} hostName={pair.hostName} sync={pair.sync} />
          <DialogFooter>
            {state.state === "running" ? (
              <Button variant="outline" size="sm" onClick={cancel}>{t("files.folderCompare.cancel")}</Button>
            ) : (
              <>
                <Button variant="outline" size="sm" onClick={again}>{t("files.folderCompare.again")}</Button>
                <Button variant="outline" size="sm" onClick={onClose}>{t("files.compare.close")}</Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}

function Body({ state, shown, onShownChange, hostName, sync }: {
  state: CompareState;
  shown: ReadonlySet<FolderCategory>;
  onShownChange(shown: ReadonlySet<FolderCategory>): void;
  hostName: string;
  sync: FolderPair["sync"];
}) {
  const { t } = useTranslation();
  switch (state.state) {
    case "running":
      return (
        <Notice>
          <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden />
          {t("files.folderCompare.running", { compared: state.compared })}
        </Notice>
      );
    case "cancelled":
      return <Notice>{t("files.folderCompare.cancelled")}</Notice>;
    case "failed":
      return <Notice alert>{t("files.folderCompare.failed", { error: errorText(t, state.error, hostName) })}</Notice>;
    case "ready":
      return <Result result={state.result} shown={shown} onShownChange={onShownChange} hostName={hostName} sync={sync} />;
  }
}

type SyncState =
  | { state: "idle" }
  | { state: "confirming" }
  | { state: "syncing" }
  | { state: "done"; report: SyncReport }
  | { state: "failed"; error: CommandError };

function Result({ result, shown, onShownChange, hostName, sync }: {
  result: FolderComparison;
  shown: ReadonlySet<FolderCategory>;
  onShownChange(shown: ReadonlySet<FolderCategory>): void;
  hostName: string;
  sync: FolderPair["sync"];
}) {
  const { t } = useTranslation();
  const counts = useMemo(() => categoryCounts(result.entries), [result]);
  const rows = useMemo(() => shownFolderEntries(result.entries, shown), [result, shown]);
  /** Checked paths of this result; a new comparison starts with none. */
  const [checkedFor, setChecked] = useState<{ for: FolderComparison; paths: ReadonlySet<string> } | null>(null);
  const checked = checkedFor?.for === result ? checkedFor.paths : emptyPaths;
  const [direction, setDirection] = useState<SyncDirection>("upload");
  const [deleting, setDeleting] = useState(false);
  const [syncFor, setSync] = useState<{ for: FolderComparison; state: SyncState } | null>(null);
  const syncState: SyncState = syncFor?.for === result ? syncFor.state : { state: "idle" };
  const deletes = deleting && syncDeletes(direction);
  const checkedEntries = useMemo(() => result.entries.filter((entry) => checked.has(entry.path)), [result, checked]);
  const plan = syncCounts(checkedEntries, direction, deletes);

  const toggle = (category: FolderCategory) => {
    const next = new Set(shown);
    if (!next.delete(category)) next.add(category);
    onShownChange(next);
  };
  const check = (paths: readonly string[], on: boolean) => {
    const next = new Set(checked);
    for (const path of paths) {
      if (on) next.add(path);
      else next.delete(path);
    }
    setChecked({ for: result, paths: next });
  };
  const shownSyncable = rows.filter(syncable).map((entry) => entry.path);
  const allShownChecked = shownSyncable.length > 0 && shownSyncable.every((path) => checked.has(path));
  const someShownChecked = shownSyncable.some((path) => checked.has(path));
  const report = (state: SyncState) => setSync({ for: result, state });
  const run = () => {
    if (!sync) return;
    report({ state: "syncing" });
    sync(checkedEntries, direction, deletes).then((done) => {
      report({ state: "done", report: done });
      setChecked({ for: result, paths: emptyPaths });
    }, (error: unknown) => report({ state: "failed", error: readCommandError(error) }));
  };

  if (result.entries.length === 0) {
    return <Notice>{t(result.excluded ? "files.folderCompare.emptyExcluded" : "files.folderCompare.empty", { excluded: result.excluded })}</Notice>;
  }
  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("files.folderCompare.filter")}>
        {folderCategories.map((category) => (
          <Button key={category} variant="outline" size="sm" aria-pressed={shown.has(category)}
            className={cn("h-7 gap-1.5 rounded-full px-2.5 text-xs", shown.has(category) ? "bg-accent text-foreground" : "text-muted-foreground")}
            onClick={() => toggle(category)}>
            {t(`files.folderCompare.categories.${category}`, { host: hostName })}
            <span className="tabular-nums">{counts[category].toLocaleString()}</span>
          </Button>
        ))}
        {result.excluded > 0 && (
          <span className="text-muted-foreground ml-auto text-xs">{t("files.folderCompare.excluded", { excluded: result.excluded })}</span>
        )}
      </div>
      {rows.length === 0 ? <Notice>{t("files.folderCompare.noneShown")}</Notice> : (
        <EntryList rows={rows} hostName={hostName} checks={sync && {
          checked,
          all: allShownChecked ? true : someShownChecked ? "indeterminate" : false,
          onCheck: (path, on) => check([path], on),
          onCheckAll: (on) => check(shownSyncable, on),
        }} />
      )}
      {sync && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs">
          <div className="flex items-center gap-1" role="radiogroup" aria-label={t("files.folderCompare.sync.direction")}>
            {syncDirections.map((choice) => (
              <Button key={choice} variant="outline" size="sm" role="radio" aria-checked={direction === choice}
                className={cn("h-7 px-2.5 text-xs", direction === choice ? "bg-accent text-foreground" : "text-muted-foreground")}
                onClick={() => setDirection(choice)}>
                {t(`files.folderCompare.sync.directions.${choice}`, { host: hostName })}
              </Button>
            ))}
          </div>
          <label className={cn("flex items-center gap-1.5", !syncDeletes(direction) && "text-muted-foreground")}>
            <Checkbox checked={deletes} disabled={!syncDeletes(direction)} onCheckedChange={(on) => setDeleting(on === true)} />
            {t(direction === "download" ? "files.folderCompare.sync.deleteLocal" : "files.folderCompare.sync.deleteRemote", { host: hostName })}
          </label>
          <SyncStatus state={syncState} hostName={hostName} />
          <Button size="sm" className="ml-auto" disabled={plan.copies + plan.deletes === 0 || syncState.state === "syncing"}
            onClick={() => plan.deletes > 0 ? report({ state: "confirming" }) : run()}>
            {t("files.folderCompare.sync.run", { count: plan.copies + plan.deletes })}
          </Button>
        </div>
      )}
      <Dialog open={syncState.state === "confirming"} onOpenChange={(open) => !open && report({ state: "idle" })}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t(direction === "download" ? "files.folderCompare.sync.confirmLocal" : "files.folderCompare.sync.confirmRemote", { count: plan.deletes, host: hostName })}</DialogTitle>
            <DialogDescription>{t("files.folderCompare.sync.confirmDescription", { count: plan.copies })}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => report({ state: "idle" })}>{t("files.cancel")}</Button>
            <Button variant="destructive" size="sm" autoFocus onClick={run}>
              {t("files.folderCompare.sync.confirm", { count: plan.deletes })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

const emptyPaths: ReadonlySet<string> = new Set();

function SyncStatus({ state, hostName }: { state: SyncState; hostName: string }) {
  const { t } = useTranslation();
  switch (state.state) {
    case "idle":
    case "confirming":
      return null;
    case "syncing":
      return <span role="status" className="text-muted-foreground">{t("files.folderCompare.sync.syncing")}</span>;
    case "failed":
      return <span role="alert" className="text-destructive">{t("files.folderCompare.sync.failed", { error: errorText(t, state.error, hostName) })}</span>;
    case "done": {
      const { queued, removed, failures, left } = state.report;
      const parts = [
        t("files.folderCompare.sync.queued", { count: queued.length }),
        removed > 0 && t("files.folderCompare.sync.removed", { count: removed }),
        left.length > 0 && t("files.folderCompare.sync.left", { count: left.length }),
      ].filter(Boolean).join(" · ");
      return (
        <span role="status" className="text-muted-foreground">
          {parts}
          {failures.length > 0 && (
            <span className="text-destructive" title={failures.map((failure) => `${failure.path}: ${failure.message}`).join("\n")}>
              {" · "}{t("files.folderCompare.sync.notRemoved", { count: failures.length })}
            </span>
          )}
        </span>
      );
    }
  }
}

interface EntryChecks {
  checked: ReadonlySet<string>;
  all: boolean | "indeterminate";
  onCheck(path: string, on: boolean): void;
  onCheckAll(on: boolean): void;
}

function EntryList({ rows, hostName, checks }: { rows: readonly FolderEntry[]; hostName: string; checks?: EntryChecks }) {
  const { t, i18n } = useTranslation();
  const privacy = usePrivacy();
  const dateFormat = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { dateStyle: "short", timeStyle: "medium" }),
    [i18n.language],
  );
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
  const { start, end } = visibleRows({ scrollTop, viewport, rowHeight, count: rows.length, overscan });
  const side = (stat: FileStat | null) => {
    if (!stat) return "";
    const when = stat.modified === null ? "" : dateFormat.format(stat.modified * 1000);
    return stat.kind === "dir" ? [t("files.folderCompare.folder"), when].filter(Boolean).join(" · ") : [formatSize(stat.size), when].filter(Boolean).join(" · ");
  };
  const columns = cn("grid items-center gap-3 px-2", checks ? "grid-cols-[1rem_9rem_minmax(0,1fr)_13rem_13rem]" : "grid-cols-[9rem_minmax(0,1fr)_13rem_13rem]");

  return (
    <div className="flex min-h-0 flex-1 flex-col rounded-md border text-xs" role="table" aria-label={t("files.folderCompare.list")} aria-rowcount={rows.length}>
      <div role="row" className={cn(columns, "text-muted-foreground h-7 shrink-0 border-b font-medium")}>
        {checks && (
          <span role="columnheader" className="flex">
            <Checkbox aria-label={t("files.folderCompare.sync.checkAll")} checked={checks.all} onCheckedChange={(on) => checks.onCheckAll(on === true)} />
          </span>
        )}
        <span role="columnheader">{t("files.folderCompare.columns.difference")}</span>
        <span role="columnheader">{t("files.folderCompare.columns.path")}</span>
        <span role="columnheader">{t("files.compare.local")}</span>
        <span role="columnheader" className="truncate">{hostName}</span>
      </div>
      <div ref={scroller} role="rowgroup" tabIndex={0} className="bg-surface focus-visible:ring-ring/50 min-h-0 flex-1 overflow-auto outline-none focus-visible:ring-[3px]"
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}>
        <div className="relative" style={{ height: rows.length * rowHeight }}>
          {rows.slice(start, end).map((entry, offset) => {
            const category = categoryOf(entry.difference);
            return (
              <div key={entry.path} role="row" aria-rowindex={start + offset + 1}
                className={cn(columns, "absolute inset-x-0")} style={{ top: (start + offset) * rowHeight, height: rowHeight }}>
                {checks && (
                  <span role="cell" className="flex" title={syncable(entry) ? undefined : t(`files.folderCompare.sync.notSyncable.${entry.difference === "kind" ? "kind" : "same"}`)}>
                    <Checkbox aria-label={privacy.text(entry.path)} disabled={!syncable(entry)}
                      checked={checks.checked.has(entry.path)} onCheckedChange={(on) => checks.onCheck(entry.path, on === true)} />
                  </span>
                )}
                <span role="cell" className={cn("truncate", categoryClass[category])}>
                  {t(`files.folderCompare.differences.${entry.difference}`, { host: hostName })}
                </span>
                <span role="cell" className="truncate font-mono" title={privacy.text(entry.path)}>{privacy.text(entry.path)}</span>
                <span role="cell" className="text-muted-foreground truncate tabular-nums">{side(entry.local)}</span>
                <span role="cell" className="text-muted-foreground truncate tabular-nums">{side(entry.remote)}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function Notice({ children, alert = false }: { children: ReactNode; alert?: boolean }) {
  return (
    <p role={alert ? "alert" : "status"}
      className={cn(alert ? "text-destructive" : "text-muted-foreground", "flex min-h-24 flex-1 items-center justify-center gap-2 p-3 text-center text-sm")}>
      {children}
    </p>
  );
}
