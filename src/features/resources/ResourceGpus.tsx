import { useTranslation } from "react-i18next";
import { formatSize } from "@/features/files/fileList";
import type { GpuReport } from "@/lib/ipc/resources";
import { ResourceDisclosure, ResourceNote } from "./ResourceDisclosure";

/**
 * The Resource panel's NVIDIA GPUs, shown only on a Host with the
 * `nvidia-smi` command (`report` is null otherwise) that finds a GPU (`hasGpus`).
 */
export function ResourceGpus({ report, expanded, onExpandedChange }: {
  report: GpuReport;
  expanded: boolean;
  onExpandedChange(expanded: boolean): void;
}) {
  const { t, i18n } = useTranslation();
  const percent = new Intl.NumberFormat(i18n.resolvedLanguage, { style: "percent", maximumFractionDigits: 0 });
  const number = new Intl.NumberFormat(i18n.resolvedLanguage, { maximumFractionDigits: 0 });
  const unknown = "–";
  return (
    <ResourceDisclosure title={t("resources.gpus.title")} expanded={expanded} onExpandedChange={onExpandedChange}>
      {report.state === "listed" ? report.gpus.length ? (
        <ul className="space-y-3 text-xs">
          {report.gpus.map((gpu) => (
            <li key={gpu.index} className="space-y-1">
              <p className="truncate font-medium" title={gpu.name}>
                {t("resources.gpus.name", { index: gpu.index, name: gpu.name })}
              </p>
              <dl className="grid grid-cols-3 gap-2">
                <GpuReading label={t("resources.gpus.utilization")}
                  value={gpu.utilizationPercent === null ? unknown : percent.format(gpu.utilizationPercent / 100)} />
                <GpuReading label={t("resources.gpus.memory")}
                  value={gpu.memory ? t("resources.usage", { used: formatSize(gpu.memory.used), total: formatSize(gpu.memory.total) }) : unknown} />
                <GpuReading label={t("resources.gpus.temperature")}
                  value={gpu.temperatureCelsius === null ? unknown
                    : t("resources.gpus.celsius", { value: number.format(gpu.temperatureCelsius) })} />
              </dl>
            </li>
          ))}
        </ul>
      ) : <ResourceNote>{t("resources.gpus.empty")}</ResourceNote>
        : <ResourceNote>{t(`resources.gpus.${report.state}`)}</ResourceNote>}
    </ResourceDisclosure>
  );
}

function GpuReading({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground truncate">{label}</dt>
      <dd className="truncate tabular-nums">{value}</dd>
    </div>
  );
}
