import { Check, Circle, CircleAlert, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { CommandError, ConnectProgress } from "@/lib/ipc/connect";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import type { Host, HostId } from "@/lib/ipc/hosts";
import { ConnectErrorPanel, type ConnectErrorFixes } from "./ConnectErrorPanel";
import { ConnectionDetailsButton } from "./ConnectionDetailsButton";
import { progressStageLabel, reachedElsewhere, type ObservedProgress } from "./connection-details";

type Stage = ConnectProgress["stage"];
export type { ObservedProgress };

/**
 * A hop's steps up to logging in. This computer resolves the address, knocks (when the Host has
 * a sequence) and reaches the port; through a Jump host, a proxy or a ProxyCommand those run
 * there, as one `reach` step.
 */
function connectionStages(hop: Hop): Stage[] {
  const opening = hop.steps.get("reach") ?? hop.steps.get("resolve") ?? hop.steps.get("knock");
  const reach: Stage[] = reachedElsewhere(opening?.from)
    ? ["reach"]
    : ["resolve", ...(hop.steps.has("knock") ? ["knock" as const] : []), "reach"];
  return [...reach, "hostKey", "authenticate"];
}

const statusStyle = {
  pending: { Icon: Circle, color: "text-muted-foreground" },
  running: { Icon: LoaderCircle, color: "text-warning motion-safe:animate-spin" },
  succeeded: { Icon: Check, color: "text-success" },
  failed: { Icon: CircleAlert, color: "text-destructive" },
};

interface Hop {
  name: string;
  jumpHost: boolean;
  steps: Map<Stage, ObservedProgress>;
}

/**
 * Each hop's steps. `host.name` is shown as given; Jump hosts' names show stand-ins for addresses
 * in privacy mode. `shell`: the target's last step opens a shell (not in a connection test).
 */
export function ConnectionSteps({ host, steps, shell = true }: {
  host: Pick<Host, "id" | "name">;
  steps: readonly ObservedProgress[];
  shell?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const privacy = usePrivacy();
  const hopName = (step: ObservedProgress) => step.hostId === host.id ? host.name : privacy.text(step.hostName);
  const running = steps.find((step) => step.status === "running");
  const [now, setNow] = useState(() => performance.now());

  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(performance.now()), 250);
    return () => clearInterval(timer);
  }, [running]);

  const hops = new Map<HostId, Hop>();
  for (const step of steps) {
    let hop = hops.get(step.hostId);
    if (!hop) {
      hop = { name: hopName(step), jumpHost: step.jumpHost, steps: new Map() };
      hops.set(step.hostId, hop);
    }
    hop.steps.set(step.stage, step);
  }
  if (!hops.has(host.id)) hops.set(host.id, { name: host.name, jumpHost: false, steps: new Map() });
  const duration = new Intl.NumberFormat(i18n.language, { minimumFractionDigits: 1, maximumFractionDigits: 1 });

  return (
    <div className="space-y-3">
      {[...hops].map(([id, hop]) => {
        const opensShell = shell && !hop.jumpHost;
        const stages: Stage[] = hop.steps.has("reused")
          ? opensShell ? ["reused", "shell"] : ["reused"]
          : opensShell ? [...connectionStages(hop), "shell"] : connectionStages(hop);
        const shown: Stage[] = hop.steps.has("waiting") ? ["waiting", ...stages] : stages;
        const name = hop.jumpHost ? t("connect.progress.jumpHost", { name: hop.name }) : hop.name;
        return (
          <div key={id} className="border-border bg-background/60 surface-specular overflow-hidden rounded-xl border">
            <h3 className="bg-muted/45 border-b border-[var(--border-subtle)] px-3.5 py-2 text-xs font-semibold break-words">{name}</h3>
            <ol aria-label={name} className="divide-y divide-[var(--border-subtle)]">
              {shown.map((stage) => {
                const step = hop.steps.get(stage);
                const status = step?.status ?? "pending";
                const { Icon, color } = statusStyle[status];
                const elapsed = step && (step.elapsedMs + (status === "running" ? Math.max(0, now - step.receivedAt) : 0));
                return (
                  <li
                    key={stage}
                    className={`flex flex-wrap items-center gap-x-2 gap-y-0.5 px-3.5 py-2 text-xs transition-colors duration-150 ${
                      status === "running" ? "bg-warning/[0.06]" : status === "failed" ? "bg-destructive/[0.06]" : ""
                    }`}
                  >
                    <Icon className={`size-3.5 shrink-0 ${color}`} aria-hidden />
                    <span className="min-w-24 flex-1 font-medium">
                      {progressStageLabel(t, { stage, from: step?.from }, privacy.text)}
                      {step?.method && <span className="text-muted-foreground font-normal"> · {t(`connect.progress.method.${step.method}`)}</span>}
                    </span>
                    <span className={status === "failed" ? "text-destructive" : "text-muted-foreground"}>
                      {t(`connect.progress.status.${status}`)}
                    </span>
                    <span className="text-muted-foreground min-w-11 text-right tabular-nums">
                      {elapsed === undefined ? "—" : t("connect.progress.seconds", { duration: duration.format(elapsed / 1000) })}
                    </span>
                  </li>
                );
              })}
            </ol>
          </div>
        );
      })}
      <span className="sr-only" role="status">
        {running && t("connect.progress.announcement", {
          host: hopName(running),
          stage: progressStageLabel(t, running, privacy.text),
        })}
      </span>
    </div>
  );
}

interface Props {
  host: Pick<Host, "id" | "name">;
  steps: ObservedProgress[];
  error: CommandError | null;
  onRetry(): void;
  onEditHost?(): void;
  onClose(): void;
  /** The Connection's details as text (`formatConnectionDetails`), offered to read and copy. */
  details?(): string;
  /** Addresses an error may name besides saved Hosts' (`ConnectErrorPanel`), e.g. a Temporary Host's. */
  addresses?: readonly string[];
  /** What the error can offer to do about itself (`ConnectErrorPanel`). */
  fixes?: ConnectErrorFixes;
}

export function ConnectionView({ host, steps, error, onRetry, onEditHost, onClose, details, addresses, fixes }: Props) {
  const { t } = useTranslation();
  return (
    <div className="bg-surface absolute inset-0 overflow-auto px-4 py-6 sm:px-6">
      <div className="mx-auto flex min-h-full max-w-lg flex-col justify-center space-y-3">
        <h2 className="text-base font-semibold">{t(error ? "connect.progress.failed" : "connect.progress.connecting")}</h2>
        <ConnectionSteps host={host} steps={steps} />
        {!error && details && <ConnectionDetailsButton details={details} />}
        {error && (
          <>
            <div className="[&>*]:m-0">
              <ConnectErrorPanel error={error} addresses={addresses} fixes={fixes} />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={onRetry}>{t("connect.progress.retry")}</Button>
              {onEditHost && <Button size="sm" variant="outline" onClick={onEditHost}>{t("hosts.edit")}</Button>}
              <Button size="sm" variant="ghost" onClick={onClose}>{t("connect.progress.close")}</Button>
              {details && <ConnectionDetailsButton details={details} />}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
