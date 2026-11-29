import { ArrowDown, ArrowUp, ChevronRight, Zap } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { formatSize } from "@/features/files/fileList";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import { readCommandError } from "@/lib/ipc/connect";
import { signalProcess, type ProcessSignal, type ProcessUsage } from "@/lib/ipc/resources";
import type { TerminalId } from "@/lib/ipc/terminal";
import { cn } from "@/lib/utils";
import { firstOrder, processRows, toggleOrder, type ProcessOrder, type ProcessSortKey } from "./process-list";

/** Signals offered, the gentlest first. */
const processSignals: readonly ProcessSignal[] = ["term", "int", "hup", "stop", "cont", "kill"];

/** Snapshots without a list, after expanding, before the panel says it cannot list them. */
const missingListsBeforeFailure = 2;

/**
 * The Resource panel's process list. `processes` is the latest snapshot's
 * list (null while not asked for yet or when `ps` failed).
 */
export function ResourceProcesses({ terminalId, expanded, onExpandedChange, processes, missing }: {
  terminalId: TerminalId;
  expanded: boolean;
  onExpandedChange(expanded: boolean): void;
  processes: readonly ProcessUsage[] | null;
  /** Snapshots in a row without a list since the section was expanded. */
  missing: number;
}) {
  const { t } = useTranslation();
  const bodyId = useId();
  return (
    <section className="border-t">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={bodyId}
        className="hover:bg-accent focus-visible:ring-ring flex w-full items-center gap-1.5 px-4 py-2 text-left text-xs font-semibold outline-none focus-visible:ring-2"
        onClick={() => onExpandedChange(!expanded)}
      >
        <ChevronRight className={cn("text-muted-foreground size-4 transition-transform", expanded && "rotate-90")} aria-hidden />
        {t("resources.processes.title")}
      </button>
      {expanded && (
        <div id={bodyId} className="px-4 pb-4">
          {processes ? <ProcessTable terminalId={terminalId} processes={processes} />
            : <p className="text-muted-foreground text-xs" role="status">
              {t(missing >= missingListsBeforeFailure ? "resources.processes.unavailable" : "resources.processes.loading")}
            </p>}
        </div>
      )}
    </section>
  );
}

function ProcessTable({ terminalId, processes }: { terminalId: TerminalId; processes: readonly ProcessUsage[] }) {
  const { t, i18n } = useTranslation();
  const privacy = usePrivacy();
  const [query, setQuery] = useState("");
  const [order, setOrder] = useState<ProcessOrder>(firstOrder);
  const [target, setTarget] = useState<ProcessUsage | null>(null);
  const { rows, matched } = processRows(processes, query, order);
  const percent = new Intl.NumberFormat(i18n.resolvedLanguage, { maximumFractionDigits: 1, minimumFractionDigits: 1 });
  const searchLabel = t("resources.processes.search");
  const columns: { key: ProcessSortKey; label: string; className: string }[] = [
    { key: "pid", label: t("resources.processes.pid"), className: "w-14 text-right" },
    { key: "user", label: t("resources.processes.user"), className: "w-20" },
    { key: "cpu", label: t("resources.processes.cpu"), className: "w-14 text-right" },
    { key: "memory", label: t("resources.processes.memory"), className: "w-20 text-right" },
    { key: "command", label: t("resources.processes.command"), className: "" },
  ];
  return (
    <div className="space-y-2">
      <Input
        type="search"
        aria-label={searchLabel}
        placeholder={searchLabel}
        className="h-7 text-xs"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <table className="w-full table-fixed text-xs">
        <thead>
          <tr className="text-muted-foreground">
            {columns.map(({ key, label, className }) => {
              const sorted = order.key === key;
              return (
                <th key={key} scope="col" className={cn("px-1 py-1 font-medium", className)}
                  aria-sort={sorted ? order.descending ? "descending" : "ascending" : "none"}>
                  <button type="button" className={cn("hover:text-foreground inline-flex items-center gap-0.5 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring", sorted && "text-foreground")}
                    onClick={() => setOrder(toggleOrder(order, key))}>
                    {label}
                    {sorted && (order.descending ? <ArrowDown className="size-3" aria-hidden /> : <ArrowUp className="size-3" aria-hidden />)}
                  </button>
                </th>
              );
            })}
            <th scope="col" className="w-8"><span className="sr-only">{t("resources.processes.actions")}</span></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((process) => {
            const command = privacy.text(process.command);
            return (
              <tr key={process.pid} className="hover:bg-accent/60 group">
                <td className="px-1 py-0.5 text-right tabular-nums">{process.pid}</td>
                <td className="truncate px-1 py-0.5" title={process.user}>{process.user}</td>
                <td className="px-1 py-0.5 text-right tabular-nums">
                  {process.cpuPercent === null ? "–" : percent.format(process.cpuPercent)}
                </td>
                <td className="px-1 py-0.5 text-right tabular-nums">{formatSize(process.memory)}</td>
                <td className="truncate px-1 py-0.5 font-mono" title={command}>{command}</td>
                <td className="py-0.5 text-right">
                  <IconButton label={t("resources.processes.signalLabel", { pid: process.pid })}
                    className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100"
                    onClick={() => setTarget(process)}>
                    <Zap />
                  </IconButton>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="text-muted-foreground text-xs" role="status">
        {matched === 0 ? t("resources.processes.noMatch")
          : matched > rows.length ? t("resources.processes.shownOf", { shown: rows.length, count: matched })
            : t("resources.processes.count", { count: matched })}
      </p>
      <Dialog open={target !== null} onOpenChange={(open) => { if (!open) setTarget(null); }}>
        {target && <SignalDialog terminalId={terminalId} process={target} onClose={() => setTarget(null)} />}
      </Dialog>
    </div>
  );
}

function SignalDialog({ terminalId, process, onClose }: {
  terminalId: TerminalId;
  process: ProcessUsage;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const signalLabel = t("resources.processes.signal");
  const [signal, setSignal] = useState<ProcessSignal>("term");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const send = () => {
    setBusy(true);
    setError(undefined);
    signalProcess(terminalId, process.pid, signal).then(onClose, (reason: unknown) => {
      const { kind, message } = readCommandError(reason);
      setBusy(false);
      setError(kind === "permissionDenied" ? t("resources.processes.permissionDenied", { pid: process.pid })
        : kind === "noSuchProcess" ? t("resources.processes.gone", { pid: process.pid })
          : t("resources.processes.failed", { message: privacy.text(message) }));
    });
  };
  return (
    <DialogContent showCloseButton={false}>
      <DialogHeader>
        <DialogTitle>{t("resources.processes.signalTitle", { pid: process.pid })}</DialogTitle>
        <DialogDescription>{t("resources.processes.signalDescription", { user: process.user })}</DialogDescription>
      </DialogHeader>
      <p className="bg-muted max-h-24 overflow-auto rounded-md px-2 py-1 font-mono text-xs break-all">
        {privacy.text(process.command)}
      </p>
      <label className="flex items-center justify-between gap-3 text-sm">
        <span>{signalLabel}</span>
        <select
          aria-label={signalLabel}
          className="border-input bg-surface text-foreground focus-visible:ring-ring h-8 rounded-md border px-2 outline-none focus-visible:ring-2"
          value={signal}
          disabled={busy}
          onChange={(event) => {
            const chosen = processSignals.find((each) => each === event.target.value);
            if (chosen) setSignal(chosen);
          }}
        >
          {processSignals.map((each) => (
            <option key={each} value={each}>{t(`resources.processes.signals.${each}`)}</option>
          ))}
        </select>
      </label>
      {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
      <DialogFooter>
        <Button variant="outline" autoFocus onClick={onClose} disabled={busy}>{t("resources.processes.cancel")}</Button>
        <Button variant="destructive" onClick={send} disabled={busy}>
          {t("resources.processes.send", { signal: signal.toUpperCase() })}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
