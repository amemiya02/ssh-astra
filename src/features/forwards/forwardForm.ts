import type { TFunction } from "i18next";
import { privateAddress } from "@/features/workspace/privacy-mode";
import type { ForwardDraft, ForwardType, PortForward } from "@/lib/ipc/forwards";
import { forwardKind } from "./kinds";

/**
 * The Port forward form's raw input values. `targetHost`/`targetPort` are where a connection
 * goes: as the server sees it for a local forward, from this machine for a remote one. Proxy
 * clients choose their own targets.
 */
export interface ForwardFormValues {
  type: ForwardType;
  label: string;
  /** Blank listens on loopback only (this machine's, or the server's for a remote forward). */
  bindAddress: string;
  bindPort: string;
  /** Listen on a port chosen when the rule starts (saved as port 0); `bindPort` is then ignored. */
  autoPort: boolean;
  targetHost: string;
  targetPort: string;
  autoStart: boolean;
  /** Connect only when a program arrives (saved only for kinds listening here). */
  onDemand: boolean;
}

export type ForwardFormField = "bindPort" | "targetHost" | "targetPort";
/** Error codes; the UI maps them to copy under `forwards.errors.*`. */
export type ForwardFormError = "required" | "port" | "listenPort";

export type ForwardFormResult =
  | { ok: true; draft: ForwardDraft }
  | { ok: false; errors: Partial<Record<ForwardFormField, ForwardFormError>> };

/** The address a blank bind address stands for. */
export function defaultBindAddress(type: ForwardType): string {
  return forwardKind(type).defaultBindAddress;
}

export function emptyForwardForm(type: ForwardType): ForwardFormValues {
  return { type, label: "", bindAddress: "", bindPort: "", autoPort: false, targetHost: "", targetPort: "", autoStart: false, onDemand: false };
}

export function forwardFormFrom(rule: PortForward): ForwardFormValues {
  const target = forwardKind(rule.type).target(rule);
  return {
    type: rule.type,
    label: rule.label,
    bindAddress: rule.bindAddress === defaultBindAddress(rule.type) ? "" : rule.bindAddress,
    bindPort: rule.bindPort === 0 ? "" : String(rule.bindPort),
    autoPort: rule.bindPort === 0,
    targetHost: target?.host ?? "",
    targetPort: target ? String(target.port) : "",
    autoStart: rule.autoStart,
    onDemand: rule.onDemand === true,
  };
}

/** Whether a kind can be on demand: it listens on this computer, where a program can arrive. */
export const canBeOnDemand = (type: ForwardType) => forwardKind(type).listensOn === "local";

export function parsePort(text: string): number | null {
  const trimmed = text.trim();
  const port = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  return port >= 1 && port <= 65535 ? port : null;
}

/** The listening port the form says: 0 for an automatic one (chosen, or typed as 0). */
export function parseListenPort(values: Pick<ForwardFormValues, "bindPort" | "autoPort">): number | null {
  return values.autoPort || values.bindPort.trim() === "0" ? 0 : parsePort(values.bindPort);
}

export function parseForwardForm(values: ForwardFormValues): ForwardFormResult {
  const errors: Partial<Record<ForwardFormField, ForwardFormError>> = {};
  const bindPort = parseListenPort(values);
  if (bindPort === null) errors.bindPort = "listenPort";
  const kind = forwardKind(values.type);
  const target = { host: values.targetHost.trim(), port: parsePort(values.targetPort) ?? 0 };
  if (kind.hasTarget) {
    if (!target.host) errors.targetHost = "required";
    if (target.port === 0) errors.targetPort = "port";
  }
  if (bindPort === null || Object.keys(errors).length > 0) return { ok: false, errors };
  const draft: ForwardDraft = {
    label: values.label.trim(),
    autoStart: values.autoStart,
    bindAddress: values.bindAddress.trim() || kind.defaultBindAddress,
    bindPort,
    ...kind.fields(target),
    ...(values.onDemand && canBeOnDemand(values.type) ? { onDemand: true } : {}),
  };
  return { ok: true, draft };
}

/** `host:port`, with an IPv6 address in brackets. */
export const hostPort = (host: string, port: number | string) =>
  host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;

/** How a listen address is shown: this machine's loopback as `localhost`. */
export const shownBindAddress = (address: string) => (address === "127.0.0.1" ? "localhost" : address);

/**
 * The two ends of a rule, as `host:port` text: where it listens (on the server for a remote
 * forward), on `port` (the rule's own unless given, e.g. the one a running automatic port got,
 * from `listenPortText`), and where connections go (`null` for proxies, whose clients choose).
 * Privacy mode shows the addresses' stand-ins.
 */
export function describeForward(
  rule: ForwardDraft,
  privacyMode = false,
  port: number | string = rule.bindPort,
): { from: string; to: string | null } {
  const bind = shownBindAddress(rule.bindAddress);
  const target = forwardKind(rule.type).target(rule);
  const end = (host: string, port: number | string) => hostPort(privateAddress(host, privacyMode), port);
  return { from: end(bind, port), to: target && end(target.host, target.port) };
}

/**
 * The port a rule listens on, as shown: `running` (the actual one, while it runs), else its own,
 * or `auto` for an automatic port not chosen yet.
 */
export function listenPortText(rule: Pick<ForwardDraft, "bindPort">, t: TFunction, running?: number): string {
  if (running !== undefined) return String(running);
  return rule.bindPort === 0 ? t("forwards.automaticPort") : String(rule.bindPort);
}
