import { LoaderCircle } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import { readCommandError, type CommandError } from "@/lib/ipc/connect";
import type { FileStat, FolderComparison, FolderEntry } from "@/lib/ipc/files";
import { cn } from "@/lib/utils";
import { errorText } from "./fileErrors";
import { formatSize, visibleRows } from "./fileList";
import { categoryCounts, categoryOf, defaultCategories, folderCategories, shownFolderEntries, type FolderCategory } from "./folder-compare";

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
}

const categoryClass: Record<FolderCategory, string> = {
  localOnly: "text-primary",
  remoteOnly: "text-primary",
  different: "text-warning",
  same: "text-muted-foreground",
};

/**
 * The difference list of a local folder and a remote folder, read-only. It compares when it
 * opens; closing it or Cancel stops a comparison still running.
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
          <Body state={state} shown={shown} onShownChange={setShown} hostName={pair.hostName} />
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

function Body({ state, shown, onShownChange, hostName }: {
  state: CompareState;
  shown: ReadonlySet<FolderCategory>;
  onShownChange(shown: ReadonlySet<FolderCategory>): void;
  hostName: string;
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
      return <Result result={state.result} shown={shown} onShownChange={onShownChange} hostName={hostName} />;
  }
}

function Result({ result, shown, onShownChange, hostName }: {
  result: FolderComparison;
  shown: ReadonlySet<FolderCategory>;
  onShownChange(shown: ReadonlySet<FolderCategory>): void;
  hostName: string;
}) {
  const { t } = useTranslation();
  const counts = useMemo(() => categoryCounts(result.entries), [result]);
  const rows = useMemo(() => shownFolderEntries(result.entries, shown), [result, shown]);
  const toggle = (category: FolderCategory) => {
    const next = new Set(shown);
    if (!next.delete(category)) next.add(category);
    onShownChange(next);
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
      {rows.length === 0 ? <Notice>{t("files.folderCompare.noneShown")}</Notice> : <EntryList rows={rows} hostName={hostName} />}
    </>
  );
}

function EntryList({ rows, hostName }: { rows: readonly FolderEntry[]; hostName: string }) {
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
  const columns = "grid grid-cols-[9rem_minmax(0,1fr)_13rem_13rem] items-center gap-3 px-2";

  return (
    <div className="flex min-h-0 flex-1 flex-col rounded-md border text-xs" role="table" aria-label={t("files.folderCompare.list")} aria-rowcount={rows.length}>
      <div role="row" className={cn(columns, "text-muted-foreground h-7 shrink-0 border-b font-medium")}>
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
