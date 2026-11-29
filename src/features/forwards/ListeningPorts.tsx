import { Eye, EyeOff, ShieldAlert } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import { Button } from "@/components/ui/button";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import { listeningPorts, type ForwardStatus, type ListeningPort, type PortForward } from "@/lib/ipc/forwards";
import type { Host } from "@/lib/ipc/hosts";
import { useSetting } from "@/lib/storage";
import { cn } from "@/lib/utils";
import {
  createListeningPortsPoller,
  listeningPortRule,
  listeningProbeInterval,
  type ListeningProbeResult,
} from "./listeningForward";
import {
  ignoredListeningPortsSetting,
  ignoredPorts,
  listeningPortMarks,
  noteListeningPorts,
  portsSeen,
  setPortIgnored,
} from "./listeningPortMarks";
import { exposedDataService } from "./portExposure";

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
 * shown; each one is forwarded to the same port here with a click. Ports that started listening
 * since the user last looked are marked New; ignored ones (saved per Host) are left out.
 */
export function ListeningPorts({ host, shown, statusOf, starting, onForward, onStart }: ListeningPortsProps) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const [result, setResult] = useState<ListeningProbeResult | null>(null);
  const [fresh, setFresh] = useState<ReadonlySet<number>>(() => new Set());
  const [ignoredByHost, setIgnoredByHost] = useSetting(ignoredListeningPortsSetting);
  const [showIgnored, setShowIgnored] = useState(false);
  const ignored = ignoredPorts(ignoredByHost, host.id);

  useEffect(() => {
    if (!shown) return;
    const poller = createListeningPortsPoller({
      probe: () => listeningPorts(host.id),
      intervalMs: listeningProbeInterval,
      onResult: (next) => {
        if (next.state === "done" && next.discovery.state === "ports") {
          const marks = noteListeningPorts(listeningPortMarks.get(host.id), next.discovery.ports.map(({ port }) => port));
          listeningPortMarks.set(host.id, marks);
          setFresh(marks.fresh);
        }
        setResult(next);
      },
    });
    poller.setShown(true);
    return () => {
      poller.dispose();
      // The user saw the list: on return only ports that appeared meanwhile are new.
      const marks = listeningPortMarks.get(host.id);
      if (marks) listeningPortMarks.set(host.id, portsSeen(marks));
      setFresh(new Set());
    };
  }, [host.id, shown]);

  const setIgnored = (port: number, ignore: boolean) => setIgnoredByHost(setPortIgnored(ignoredByHost, host.id, port, ignore));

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
    const ignoredHere = result.discovery.ports.filter(({ port }) => ignored.includes(port));
    const listed = showIgnored ? result.discovery.ports : result.discovery.ports.filter(({ port }) => !ignored.includes(port));
    body = (
      <>
        {listed.length > 0 && (
          <ul aria-label={t("forwards.listening.listLabel", { host: hostName })} className="mt-2 divide-y border-y">
            {listed.map((port) => {
              const rule = listeningPortRule(host.forwards, port);
              // A waiting on-demand rule already listens here too.
              const running = rule !== undefined && ["running", "waiting"].includes(statusOf(rule).state);
              const programs = port.processes.map((name) => privacy.text(name)).join(", ");
              const isIgnored = ignored.includes(port.port);
              const exposed = exposedDataService(port);
              return (
                <li key={port.port} data-listening-port={port.port} className={cn("flex items-center gap-3 py-2", isIgnored && "text-muted-foreground")}>
                  <span className="w-14 shrink-0 font-mono font-medium tabular-nums">{port.port}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate">{programs || <span className="text-muted-foreground">{t("forwards.listening.unknownProgram")}</span>}</span>
                      {fresh.has(port.port) && !isIgnored && (
                        <span title={t("forwards.listening.newHint")} className="text-primary border-primary/40 shrink-0 rounded-sm border px-1 text-xs leading-4">
                          {t("forwards.listening.new")}
                        </span>
                      )}
                    </div>
                    <div className="text-muted-foreground truncate font-mono text-xs">
                      {port.addresses.map((address) => privacy.address(address)).join(", ")}
                    </div>
                    {exposed && (
                      <p className="text-warning mt-0.5 flex items-start gap-1 text-xs">
                        <ShieldAlert aria-hidden className="mt-px size-3.5 shrink-0" />
                        {t("forwards.listening.exposed", { service: exposed, host: hostName })}
                      </p>
                    )}
                  </div>
                  {isIgnored ? null : running ? (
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
                  {isIgnored ? (
                    <IconButton label={t("forwards.listening.unignore", { port: port.port })} onClick={() => setIgnored(port.port, false)}>
                      <Eye />
                    </IconButton>
                  ) : (
                    <IconButton label={t("forwards.listening.ignore", { port: port.port })} onClick={() => setIgnored(port.port, true)}>
                      <EyeOff />
                    </IconButton>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {ignoredHere.length > 0 && (
          <p className="text-muted-foreground mt-2 flex items-center gap-2 text-xs">
            {t("forwards.listening.ignoredCount", { count: ignoredHere.length })}
            <Button variant="link" size="xs" className="h-auto p-0 text-xs" onClick={() => setShowIgnored(!showIgnored)}>
              {showIgnored ? t("forwards.listening.hideIgnored") : t("forwards.listening.showIgnored")}
            </Button>
          </p>
        )}
      </>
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
