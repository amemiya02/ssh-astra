import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import { listeningPorts, type ForwardStatus, type ListeningPort, type PortForward } from "@/lib/ipc/forwards";
import type { Host } from "@/lib/ipc/hosts";
import {
  createListeningPortsPoller,
  listeningPortRule,
  listeningProbeInterval,
  type ListeningProbeResult,
} from "./listeningForward";

interface ListeningPortsProps {
  host: Host;
  /** Whether the tab is shown and its Window's page visible: it probes only then. */
  shown: boolean;
  statusOf(rule: PortForward): ForwardStatus;
  /** Whether the rule is starting now. */
  starting(rule: PortForward): boolean;
  /** Saves the one-click rule for `port` and starts it. */
  onForward(port: ListeningPort): void;
  onStart(rule: PortForward): void;
}

/**
 * The TCP ports the Host listens on, probed on a fixed interval over its live Connection while
 * shown; each one is forwarded to the same port here with a click.
 */
export function ListeningPorts({ host, shown, statusOf, starting, onForward, onStart }: ListeningPortsProps) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const [result, setResult] = useState<ListeningProbeResult | null>(null);

  useEffect(() => {
    if (!shown) return;
    const poller = createListeningPortsPoller({
      probe: () => listeningPorts(host.id),
      intervalMs: listeningProbeInterval,
      onResult: setResult,
    });
    poller.setShown(true);
    return () => poller.dispose();
  }, [host.id, shown]);

  const hostName = privacy.hostName(host);
  let body: ReactNode;
  if (result === null) {
    body = <Note>{t("forwards.listening.checking")}</Note>;
  } else if (result.state === "failed") {
    body = (
      <Note>
        {result.error.kind === "notConnected"
          ? t("forwards.listening.notConnected", { host: hostName })
          : privacy.text(t("forwards.listening.failed", { message: result.error.message }))}
      </Note>
    );
  } else if (result.discovery.state === "unavailable") {
    body = <Note>{t("forwards.listening.unavailable", { host: hostName })}</Note>;
  } else if (result.discovery.ports.length === 0) {
    body = <Note>{t("forwards.listening.none")}</Note>;
  } else {
    body = (
      <ul aria-label={t("forwards.listening.listLabel", { host: hostName })} className="mt-2 divide-y border-y">
        {result.discovery.ports.map((port) => {
          const rule = listeningPortRule(host.forwards, port);
          const running = rule !== undefined && statusOf(rule).state === "running";
          const programs = port.processes.map((name) => privacy.text(name)).join(", ");
          return (
            <li key={port.port} data-listening-port={port.port} className="flex items-center gap-3 py-2">
              <span className="w-14 shrink-0 font-mono font-medium tabular-nums">{port.port}</span>
              <div className="min-w-0 flex-1">
                <div className="truncate">{programs || <span className="text-muted-foreground">{t("forwards.listening.unknownProgram")}</span>}</div>
                <div className="text-muted-foreground truncate font-mono text-xs">
                  {port.addresses.map((address) => privacy.address(address)).join(", ")}
                </div>
              </div>
              {running ? (
                <span className="text-muted-foreground shrink-0 text-xs">
                  {t("forwards.listening.forwarded", { port: port.port })}
                </span>
              ) : rule ? (
                <Button variant="outline" size="xs" disabled={starting(rule)} onClick={() => onStart(rule)}>
                  {t("forwards.start")}
                </Button>
              ) : (
                <Button
                  variant="outline"
                  size="xs"
                  aria-label={t("forwards.listening.forwardLabel", { port: port.port })}
                  onClick={() => onForward(port)}
                >
                  {t("forwards.listening.forward")}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <section aria-labelledby="listening-ports-title" className="mt-8">
      <h3 id="listening-ports-title" className="text-[13px] leading-5 font-semibold">{t("forwards.listening.title")}</h3>
      <p className="text-muted-foreground text-xs">{t("forwards.listening.lead", { host: hostName })}</p>
      {body}
    </section>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p role="status" className="text-muted-foreground mt-2 text-xs">{children}</p>;
}
