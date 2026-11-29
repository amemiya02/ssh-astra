import { parseProxyForm, proxyFormFrom, type ProxyField, type ProxyFormValues } from "@/features/connect/proxy-form";
import type { Group, GroupDefaults, GroupId, HostDefaultField, HostId } from "@/lib/ipc/hosts";

export interface InheritedValue<F extends HostDefaultField> {
  value: NonNullable<GroupDefaults[F]>;
  /** The Group that sets it. */
  group: Group;
}

/** A Group default that means "not set": the same rule as the core's. */
function isSet(value: GroupDefaults[HostDefaultField]): boolean {
  if (value === undefined || value === null || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return value.mode !== "inherit";
  return true;
}

/**
 * The value a Host in `groupId` takes for `field` when it leaves the field unset: the nearest
 * Group that sets it, outwards (`sshastra_core::hosts::ResolvedHost` does the same for saved
 * Hosts). A Group's Jump host never applies to `hostId` itself. `undefined`: the global setting.
 */
export function inheritedValue<F extends HostDefaultField>(
  groups: readonly Group[],
  groupId: GroupId | null,
  field: F,
  hostId?: HostId,
): InheritedValue<F> | undefined {
  const byId = new Map(groups.map((group) => [group.id, group]));
  const seen = new Set<GroupId>();
  for (let id = groupId; id !== null && !seen.has(id); ) {
    seen.add(id);
    const group = byId.get(id);
    if (!group) return undefined;
    const value = group.defaults?.[field];
    if (isSet(value)) {
      if (field === "jumpHost" && value === hostId) return undefined;
      return { value: value as NonNullable<GroupDefaults[F]>, group };
    }
    id = group.parentId;
  }
  return undefined;
}

/** The Group defaults dialog's raw input values; blank leaves a field unset. */
export interface GroupDefaultsFormValues {
  user: string;
  port: string;
  /** A Host id, or "" for none. */
  jumpHost: string;
  proxy?: ProxyFormValues;
  keepaliveSeconds: string;
  terminalScheme?: string;
  tags: string[];
}

export type GroupDefaultsFormErrors = Partial<Record<"port" | "keepaliveSeconds", "port" | "keepaliveSeconds"> & Record<ProxyField, ProxyField>>;

export function groupDefaultsFormFrom(defaults: GroupDefaults | undefined): GroupDefaultsFormValues {
  const form: GroupDefaultsFormValues = {
    user: defaults?.user ?? "",
    port: defaults?.port === undefined ? "" : String(defaults.port),
    jumpHost: defaults?.jumpHost ?? "",
    keepaliveSeconds: defaults?.keepaliveSeconds === undefined ? "" : String(defaults.keepaliveSeconds),
    tags: defaults?.tags ?? [],
  };
  if (defaults?.proxy) form.proxy = proxyFormFrom(defaults.proxy);
  if (defaults?.terminalScheme) form.terminalScheme = defaults.terminalScheme;
  return form;
}

export function parseGroupDefaultsForm(
  values: GroupDefaultsFormValues,
): { ok: true; defaults: GroupDefaults } | { ok: false; errors: GroupDefaultsFormErrors } {
  const errors: GroupDefaultsFormErrors = {};
  const user = values.user.trim();
  const portText = values.port.trim();
  const keepaliveText = values.keepaliveSeconds.trim();
  const port = Number(portText);
  if (portText && !(/^\d+$/.test(portText) && port >= 1 && port <= 65535)) errors.port = "port";
  const keepaliveSeconds = Number(keepaliveText);
  if (keepaliveText && !(/^\d+$/.test(keepaliveText) && keepaliveSeconds <= 0xffff_ffff)) {
    errors.keepaliveSeconds = "keepaliveSeconds";
  }
  const proxy = parseProxyForm(values.proxy);
  if (!proxy.ok) Object.assign(errors, proxy.errors);
  if (!proxy.ok || Object.keys(errors).length > 0) return { ok: false, errors };
  const defaults: GroupDefaults = {};
  if (user) defaults.user = user;
  if (portText) defaults.port = port;
  if (values.jumpHost) defaults.jumpHost = values.jumpHost;
  if (proxy.proxy.mode !== "inherit") defaults.proxy = proxy.proxy;
  if (keepaliveText) defaults.keepaliveSeconds = keepaliveSeconds;
  if (values.terminalScheme) defaults.terminalScheme = values.terminalScheme;
  if (values.tags.length > 0) defaults.tags = values.tags;
  return { ok: true, defaults };
}
