import { readCommandError, type CommandError } from "@/lib/ipc/connect";
import type { ForwardDraft, ListeningPort, PortDiscovery, PortForward } from "@/lib/ipc/forwards";

/** How often the Port forwards tab probes the Host's listening ports while it is shown. */
export const listeningProbeInterval = 5000;

/**
 * The rule one click makes for a listening port: a local forward from the same port number here
 * (on the default loopback) to where the server reaches the port. It never starts on connect.
 */
export function listeningForwardDraft(port: ListeningPort): ForwardDraft {
  return {
    type: "local",
    label: port.processes[0] ?? "",
    autoStart: false,
    bindAddress: "",
    bindPort: port.port,
    remoteHost: port.target,
    remotePort: port.port,
  };
}

const loopbackNames = (host: string) => host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);

/** The Host's local rule that already forwards `port` to the same port here, if any. */
export function listeningPortRule(rules: readonly PortForward[], port: ListeningPort): PortForward | undefined {
  return rules.find((rule) =>
    rule.type === "local"
    && rule.bindPort === port.port
    && rule.remotePort === port.port
    && (rule.remoteHost === port.target || (loopbackNames(rule.remoteHost) && loopbackNames(port.target))));
}

/** A finished probe: what it found, or why it failed (e.g. `notConnected`). */
export type ListeningProbeResult =
  | { state: "done"; discovery: PortDiscovery }
  | { state: "failed"; error: CommandError };

/**
 * Probes while shown: once at once, then `intervalMs` after each probe ends (never two at a
 * time). Hiding stops it and drops the answer of a probe still running.
 */
export function createListeningPortsPoller({ probe, intervalMs, onResult }: {
  probe(): Promise<PortDiscovery>;
  intervalMs: number;
  onResult(result: ListeningProbeResult): void;
}) {
  let shown = false;
  /** Bumped on every hide, so a probe from an earlier showing is ignored. */
  let showing = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;

  const run = () => {
    timer = undefined;
    running = true;
    const mine = showing;
    probe().then(
      (discovery) => ({ state: "done", discovery }) as const,
      (error: unknown) => ({ state: "failed", error: readCommandError(error) }) as const,
    ).then((result) => {
      if (mine !== showing) return;
      running = false;
      onResult(result);
      if (shown) timer = setTimeout(run, intervalMs);
    });
  };

  const stop = () => {
    showing += 1;
    running = false;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  return {
    setShown(next: boolean) {
      if (next === shown) return;
      shown = next;
      if (!shown) stop();
      else if (!running && timer === undefined) run();
    },
    dispose() {
      shown = false;
      stop();
    },
  };
}
