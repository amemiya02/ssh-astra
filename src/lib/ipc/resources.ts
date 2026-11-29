import { Channel, invoke } from "@tauri-apps/api/core";
import type { ResourceInterval } from "@/features/resources/resource-settings";
import type { TerminalId } from "./terminal";

export interface ResourceUsage {
  used: number;
  total: number;
}

export interface ResourceSnapshot {
  cpuPercent: number | null;
  cores: number;
  load: [number, number, number];
  memory: ResourceUsage;
  swap: ResourceUsage;
  disks: (ResourceUsage & { mount: string })[];
  network: { name: string; receiveRate: number | null; sendRate: number | null }[];
  uptimeSeconds: number;
  /** Every process listed, while the processes section is asked for and `ps` works. */
  processes: ProcessUsage[] | null;
  /** Null when the Host has no `docker` command. */
  containers: ContainerReport | null;
  /** Null when the Host has no `nvidia-smi` command. */
  gpus: GpuReport | null;
}

/**
 * `notSampled` while the section is not asked for; `denied` when the daemon
 * refuses the login user; `unavailable` when it is not running or too slow.
 */
export type ContainerReport =
  | { state: "listed"; containers: Container[] }
  | { state: "notSampled" | "denied" | "unavailable" };

export type ContainerState =
  "created" | "running" | "paused" | "restarting" | "removing" | "exited" | "dead" | "unknown";

export interface Container {
  id: string;
  name: string;
  image: string;
  state: ContainerState;
  /** Docker's own words, e.g. "Up 3 hours (healthy)". */
  status: string;
  /** Published ports as Docker lists them; may be empty. */
  ports: string;
}

/** `unavailable` when nvidia-smi fails (no driver, no GPU). */
export type GpuReport = { state: "listed"; gpus: Gpu[] } | { state: "notSampled" | "unavailable" };

export interface Gpu {
  index: number;
  name: string;
  /** Null where the card or driver does not report it. */
  utilizationPercent: number | null;
  memory: ResourceUsage | null;
  temperatureCelsius: number | null;
}

export interface ProcessUsage {
  pid: number;
  user: string;
  /** Share of one core since the previous sample (above 100 on several cores); null at first. */
  cpuPercent: number | null;
  /** Resident bytes. */
  memory: number;
  command: string;
}

/** Optional parts of a sample, read only while the panel shows them. */
export type ResourceSection = "processes" | "containers" | "gpus";

export type ProcessSignal = "term" | "int" | "hup" | "kill" | "stop" | "cont";

export type ResourceEvent = { type: "snapshot"; snapshot: ResourceSnapshot } | { type: "unsupported" | "unavailable" };

/** Streams a remote Terminal's resources until the subscription is stopped. */
export function watchResources(
  id: TerminalId,
  intervalSeconds: ResourceInterval,
  emit: (event: ResourceEvent) => void,
  sections: readonly ResourceSection[] = [],
) {
  let active = true;
  const onEvent = new Channel<ResourceEvent>((event) => { if (active) emit(event); });
  const subscription = onEvent.id;
  const started = invoke<void>("terminal_resources_start", { id, onEvent, intervalSeconds, sections });
  let updates = started.catch(() => { if (active) emit({ type: "unavailable" }); });
  return {
    setInterval(intervalSeconds: ResourceInterval) {
      // Register first and deliver changes in order, even when the user clicks quickly.
      updates = updates.then(() => {
        if (active) return invoke<void>("terminal_resources_set_interval", { id, subscription, intervalSeconds })
          .catch(() => undefined);
      });
    },
    setSections(sections: readonly ResourceSection[]) {
      updates = updates.then(() => {
        if (active) return invoke<void>("terminal_resources_set_sections", { id, subscription, sections })
          .catch(() => undefined);
      });
    },
    stop() {
      active = false;
      void started.then(() => invoke("terminal_resources_stop", { id, subscription })).catch(() => undefined);
    },
  };
}

/**
 * Sends `signal` to process `pid` on the Terminal's Host as its login user.
 * Fails with kind `permissionDenied`, `noSuchProcess` or `signalFailed`.
 */
export function signalProcess(id: TerminalId, pid: number, signal: ProcessSignal) {
  return invoke<void>("terminal_process_signal", { id, pid, signal });
}
