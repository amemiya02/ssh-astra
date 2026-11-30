import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { formatSize } from "@/features/files/fileList";
import type { GpuReport, ResourceSnapshot, ResourceUsage } from "@/lib/ipc/resources";
import type { TerminalId } from "@/lib/ipc/terminal";
import { getSetting, useSetting, watchSetting } from "@/lib/storage";
import { resourceIntervals, resourceSetting, withSection } from "./resource-settings";
import { recordResourceSample, resizeResourceHistory, type ResourceHistories, type ResourceTrendSample } from "./resource-history";
import { sampleResources, type ResourceStatus } from "./resource-retry";
import { ResourceContainers } from "./ResourceContainers";
import { ResourceGpus } from "./ResourceGpus";
import { ResourceProcesses } from "./ResourceProcesses";
import { ResourceTrends } from "./ResourceTrends";

export function ResourcePanel({ terminalId, generation, histories }: {
  terminalId: TerminalId;
  generation: number;
  histories: ResourceHistories;
}) {
  const { t } = useTranslation();
  const [settings, setSettings] = useSetting(resourceSetting);
  const { intervalSeconds, expanded } = settings;
  const [event, setEvent] = useState<ResourceStatus>();
  const [missingLists, setMissingLists] = useState(0);
  const sampler = useRef<{ retry(): void }>(null);
  const [history, setHistory] = useState<readonly ResourceTrendSample[]>([]);
  useEffect(() => {
    let visible = true;
    let { intervalSeconds: activeInterval, expanded: activeSections } = getSetting(resourceSetting);
    const cached = histories.get(terminalId);
    let samples: readonly ResourceTrendSample[] = [];
    if (cached?.generation === generation) {
      samples = cached.interval === activeInterval ? cached.samples
        : resizeResourceHistory(cached.samples, performance.now(), activeInterval);
    }
    const storeHistory = (next: readonly ResourceTrendSample[]) => {
      samples = next;
      histories.set(terminalId, { generation, interval: activeInterval, samples });
      setHistory(samples);
    };
    const subscription = sampleResources(terminalId, activeInterval, (next) => {
      if (!visible) return;
      setEvent(next);
      if (next.type === "snapshot") {
        const listed = next.snapshot.processes !== null || !activeSections.includes("processes");
        setMissingLists((count) => listed ? 0 : count + 1);
        storeHistory(recordResourceSample(samples, next.snapshot, performance.now(), activeInterval));
      }
    }, undefined, activeSections);
    const unwatch = watchSetting(resourceSetting, ({ intervalSeconds, expanded }) => {
      if (activeSections.join() !== expanded.join()) {
        activeSections = expanded;
        setMissingLists(0);
        subscription.setSections(expanded);
      }
      if (activeInterval === intervalSeconds) return;
      activeInterval = intervalSeconds;
      if (samples.length) storeHistory(resizeResourceHistory(samples, performance.now(), intervalSeconds));
      subscription.setInterval(intervalSeconds);
    });
    sampler.current = subscription;
    return () => {
      visible = false;
      sampler.current = null;
      unwatch();
      subscription.stop();
    };
  }, [generation, histories, terminalId]);

  const intervalLabel = t("resources.sampleInterval");
  return (
    <>
      <label className="text-muted-foreground flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-xs">
        <span>{intervalLabel}</span>
        <select
          aria-label={intervalLabel}
          className="border-input bg-surface text-foreground focus-visible:ring-ring h-7 rounded-md border px-2 outline-none focus-visible:ring-2"
          value={intervalSeconds}
          onChange={(event) => {
            const selected = resourceIntervals.find((seconds) => seconds === Number(event.target.value));
            if (selected !== undefined) setSettings({ ...settings, intervalSeconds: selected });
          }}
        >
          {resourceIntervals.map((seconds) => (
            <option key={seconds} value={seconds}>{t("resources.sampleSeconds", { count: seconds })}</option>
          ))}
        </select>
      </label>
      {event?.type === "snapshot" ? (
        <>
          <ResourceReadings snapshot={event.snapshot} />
          <ResourceTrends history={history} />
          <ResourceProcesses terminalId={terminalId} expanded={expanded.includes("processes")}
            onExpandedChange={(shown) => setSettings({ ...settings, expanded: withSection(expanded, "processes", shown) })}
            processes={event.snapshot.processes} missing={missingLists} />
          {event.snapshot.containers && (
            <ResourceContainers report={event.snapshot.containers} expanded={expanded.includes("containers")}
              onExpandedChange={(shown) => setSettings({ ...settings, expanded: withSection(expanded, "containers", shown) })} />
          )}
          {event.snapshot.gpus && hasGpus(event.snapshot.gpus) && (
            <ResourceGpus report={event.snapshot.gpus} expanded={expanded.includes("gpus")}
              onExpandedChange={(shown) => setSettings({ ...settings, expanded: withSection(expanded, "gpus", shown) })} />
          )}
        </>
      ) : (
        <div className="text-muted-foreground space-y-3 p-4 text-sm" role="status">
          <p>{event?.type === "unsupported" ? t("resources.unsupported")
            : event?.type === "retrying" ? t("resources.retrying", { attempt: event.attempt, attempts: event.attempts })
              : event?.type === "failed" ? t("resources.unavailable") : t("resources.loading")}</p>
          {event?.type === "failed" && (
            <Button size="sm" variant="outline" onClick={() => {
              setEvent(undefined);
              sampler.current?.retry();
            }}>{t("resources.retry")}</Button>
          )}
        </div>
      )}
    </>
  );
}

function ResourceReadings({ snapshot }: { snapshot: ResourceSnapshot }) {
  const { t, i18n } = useTranslation();
  const { cpuPercent, cores, load, memory, swap, disks, network, uptimeSeconds } = snapshot;
  const number = new Intl.NumberFormat(i18n.resolvedLanguage, { maximumFractionDigits: 2 });
  const percent = new Intl.NumberFormat(i18n.resolvedLanguage, { style: "percent", maximumFractionDigits: 1 });
  const units = new Intl.ListFormat(i18n.resolvedLanguage, { type: "unit", style: "short" });
  const unit = (value: number, unit: Intl.NumberFormatOptions["unit"]) =>
    new Intl.NumberFormat(i18n.resolvedLanguage, { style: "unit", unit }).format(value);
  const days = Math.floor(uptimeSeconds / 86400);
  const hours = Math.floor(uptimeSeconds / 3600) % 24;
  const minutes = Math.floor(uptimeSeconds / 60) % 60;
  const uptime = units.format(days ? [unit(days, "day"), unit(hours, "hour")]
    : hours ? [unit(hours, "hour"), unit(minutes, "minute")]
      : minutes ? [unit(minutes, "minute")] : [unit(Math.floor(uptimeSeconds), "second")]);
  const usage = ({ used, total }: ResourceUsage) =>
    t("resources.usage", { used: formatSize(used), total: formatSize(total) });
  const rate = (value: number | null) =>
    value === null ? t("resources.waiting") : t("resources.rate", { size: formatSize(Math.round(value)) });
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-x-5 gap-y-4 p-4 text-xs">
      <div className="space-y-3">
        <dl className="space-y-2">
          <ResourceRow label={t("resources.cpu")} value={t("resources.cpuValue", {
            usage: cpuPercent === null ? t("resources.waiting") : percent.format(cpuPercent / 100),
            count: cores,
          })} />
          <ResourceRow label={t("resources.load")} value={load.map((value) => number.format(value)).join(" / ")} />
          <ResourceRow label={t("resources.memory")} value={usage(memory)} />
          <ResourceRow label={t("resources.swap")} value={usage(swap)} />
          <ResourceRow label={t("resources.uptime")} value={uptime} />
        </dl>
      </div>
      <div className="min-w-0 space-y-2">
        <h3 className="font-semibold">{t("resources.disks")}</h3>
        {disks.length ? <dl className="space-y-2">
          {disks.map((disk) => <ResourceRow key={disk.mount} label={disk.mount} value={usage(disk)} path />)}
        </dl> : <p className="text-muted-foreground">{t("resources.emptyDisks")}</p>}
      </div>
      <div className="min-w-0 space-y-2">
        <h3 className="font-semibold">{t("resources.network")}</h3>
        {network.length ? <dl className="space-y-2">
          {network.map((link) => (
            <ResourceRow key={link.name} label={link.name}
              value={t("resources.networkValue", { receive: rate(link.receiveRate), send: rate(link.sendRate) })} />
          ))}
        </dl> : <p className="text-muted-foreground">{t("resources.emptyNetwork")}</p>}
      </div>
    </div>
  );
}

function ResourceRow({ label, value, path }: { label: string; value: string; path?: boolean }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-2">
      <dt className={path ? "min-w-0 truncate font-mono" : "text-muted-foreground min-w-0 truncate"} title={label}>{label}</dt>
      <dd className="max-w-[75%] text-right tabular-nums">{value}</dd>
    </div>
  );
}

/**
 * Whether the Host may have a GPU to show: `nvidia-smi` that has not answered yet, or listed
 * some. One that fails (no driver, no GPU) or lists none hides the section.
 */
function hasGpus(report: GpuReport): boolean {
  return report.state === "notSampled" || (report.state === "listed" && report.gpus.length > 0);
}

