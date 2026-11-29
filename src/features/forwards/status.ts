import type { TFunction } from "i18next";
import type { ForwardEvent, PortForward } from "@/lib/ipc/forwards";
import type { Host, HostId } from "@/lib/ipc/hosts";
import { describeForward, listenPortText } from "./forwardForm";
import { forwardKind } from "./kinds";

/**
 * A running rule as the status bar lists it: `localhost:15432 → db:5432`, `SOCKS localhost:1080`,
 * on `port`, the one it listens on (an automatic port's actual one).
 */
export function forwardStatusText(rule: PortForward, t: TFunction, privacyMode = false, port?: number): string {
  const { from, to } = describeForward(rule, privacyMode, listenPortText(rule, t, port));
  return t(forwardKind(rule.type).status, { from, to: to ?? "" });
}

/**
 * The status bar's Port forwards segment: running and waiting (on-demand, no Connection) rules
 * counted apart, each worded in the title; `null` when there are none.
 */
export function forwardsSegment(running: string[], waiting: string[], t: TFunction): { text: string; title: string } | null {
  if (running.length === 0 && waiting.length === 0) return null;
  const text = [
    running.length > 0 ? t("status.forwardsCount", { count: running.length }) : null,
    waiting.length > 0 ? t("status.forwardsWaitingCount", { count: waiting.length }) : null,
  ].filter((part) => part !== null).join(" · ");
  const title = [
    running.length > 0 ? t("status.forwards", { list: running.join(", ") }) : null,
    waiting.length > 0 ? t("status.forwardsWaiting", { list: waiting.join(", ") }) : null,
  ].filter((part) => part !== null).join("\n");
  return { text, title };
}

/** A running Port forward with the Host and saved rule it belongs to, and the port it listens on. */
export interface RunningRule {
  host: Host;
  rule: PortForward;
  port: number;
}

/** Running (or waiting) forwards whose Host and rule are still saved, in the order given. */
export function runningRules(running: ForwardEvent[], hosts: Host[]): RunningRule[] {
  return running.flatMap((event) => {
    const host = hosts.find((h) => h.id === event.hostId);
    const rule = host?.forwards.find((f) => f.id === event.forwardId);
    const port = event.status.state === "running" || event.status.state === "waiting" ? event.status.port : rule?.bindPort;
    return host && rule && port !== undefined ? [{ host, rule, port }] : [];
  });
}

/**
 * The Hosts with a live Connection, as the status bar lists them: those with a connected
 * Terminal first, then those held by "Connect only" (`held`), then those held open only by
 * running Port forwards; each once.
 */
export function activeConnections(
  terminalHosts: Host[],
  running: ForwardEvent[],
  hosts: Host[],
  held: HostId[] = [],
): Host[] {
  const active = new Map(terminalHosts.map((h) => [h.id, h]));
  for (const id of held) {
    const host = hosts.find((h) => h.id === id);
    if (host && !active.has(id)) active.set(id, host);
  }
  for (const { host } of runningRules(running, hosts)) {
    if (!active.has(host.id)) active.set(host.id, host);
  }
  return [...active.values()];
}
