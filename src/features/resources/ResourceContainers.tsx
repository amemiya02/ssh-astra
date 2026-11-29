import { useTranslation } from "react-i18next";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import type { ContainerReport, ContainerState } from "@/lib/ipc/resources";
import { cn } from "@/lib/utils";
import { ResourceDisclosure, ResourceNote } from "./ResourceDisclosure";

const stateDots: Record<ContainerState, string> = {
  running: "bg-success",
  paused: "bg-warning",
  restarting: "bg-warning",
  removing: "bg-warning",
  created: "bg-muted-foreground",
  exited: "bg-muted-foreground",
  dead: "bg-destructive",
  unknown: "bg-muted-foreground",
};

/**
 * The Resource panel's Docker containers, shown only on a Host with the
 * `docker` command (`report` is null otherwise).
 */
export function ResourceContainers({ report, expanded, onExpandedChange }: {
  report: ContainerReport;
  expanded: boolean;
  onExpandedChange(expanded: boolean): void;
}) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  return (
    <ResourceDisclosure title={t("resources.containers.title")} expanded={expanded} onExpandedChange={onExpandedChange}>
      {report.state === "listed" ? report.containers.length ? (
        <div className="space-y-2">
          <table className="w-full table-fixed text-xs">
            <thead>
              <tr className="text-muted-foreground text-left">
                <th scope="col" className="w-1/4 px-1 py-1 font-medium">{t("resources.containers.name")}</th>
                <th scope="col" className="w-1/3 px-1 py-1 font-medium">{t("resources.containers.image")}</th>
                <th scope="col" className="px-1 py-1 font-medium">{t("resources.containers.status")}</th>
              </tr>
            </thead>
            <tbody>
              {report.containers.map((container) => {
                const name = privacy.text(container.name);
                const image = privacy.text(container.image);
                const status = privacy.text(container.status);
                const ports = privacy.text(container.ports);
                return (
                  <tr key={container.id} className="hover:bg-accent/60 align-top">
                    <td className="truncate px-1 py-0.5 font-mono" title={name}>{name}</td>
                    <td className="truncate px-1 py-0.5 font-mono" title={image}>{image}</td>
                    <td className="px-1 py-0.5">
                      <span className="flex min-w-0 items-center gap-1.5" title={status}>
                        <span className={cn("size-1.5 shrink-0 rounded-full", stateDots[container.state])} aria-hidden />
                        <span className="truncate">{status}</span>
                      </span>
                      {ports && <span className="text-muted-foreground block truncate font-mono" title={ports}>{ports}</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="text-muted-foreground text-xs" role="status">
            {t("resources.containers.count", { count: report.containers.length })}
          </p>
        </div>
      ) : <ResourceNote>{t("resources.containers.empty")}</ResourceNote>
        : <ResourceNote>{t(`resources.containers.${report.state}`)}</ResourceNote>}
    </ResourceDisclosure>
  );
}
