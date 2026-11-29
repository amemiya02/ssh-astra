import { watchResources, type ResourceEvent, type ResourceSection } from "@/lib/ipc/resources";
import type { TerminalId } from "@/lib/ipc/terminal";
import type { ResourceInterval } from "./resource-settings";

/** Waits before each new try after sampling fails; past the last one the panel offers Retry. */
export const resourceRetryDelays = [2_000, 4_000, 8_000, 16_000, 32_000] as const;

export type ResourceStatus = ResourceEvent
  | { type: "retrying"; attempt: number; attempts: number }
  | { type: "failed" };

/**
 * Watches a Terminal's resources and starts a new sampler whenever one fails,
 * waiting longer each time; a snapshot starts the delays over. Independent of
 * how the Host is sampled: any `unavailable` from the stream counts as a failure.
 */
export function sampleResources(
  id: TerminalId,
  intervalSeconds: ResourceInterval,
  emit: (status: ResourceStatus) => void,
  watch: typeof watchResources = watchResources,
  initialSections: readonly ResourceSection[] = [],
) {
  let interval = intervalSeconds;
  let sections = initialSections;
  let failures = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let current: ReturnType<typeof watchResources> | undefined;

  const start = () => {
    const subscription = watch(id, interval, (event) => {
      if (stopped || current !== subscription) return;
      if (event.type !== "unavailable") {
        if (event.type === "snapshot") failures = 0;
        emit(event);
        return;
      }
      subscription.stop();
      current = undefined;
      const delay = resourceRetryDelays[failures];
      if (delay === undefined) {
        emit({ type: "failed" });
        return;
      }
      failures += 1;
      emit({ type: "retrying", attempt: failures, attempts: resourceRetryDelays.length });
      timer = setTimeout(() => {
        timer = undefined;
        if (!stopped) start();
      }, delay);
    }, sections);
    current = subscription;
  };
  start();

  return {
    setInterval(next: ResourceInterval) {
      interval = next;
      current?.setInterval(next);
    },
    /** The optional sections asked for from the next sample on, kept across retries. */
    setSections(next: readonly ResourceSection[]) {
      sections = next;
      current?.setSections(next);
    },
    /** Tries again now, with the delays started over. */
    retry() {
      if (stopped || current) return;
      clearTimeout(timer);
      timer = undefined;
      failures = 0;
      start();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      current?.stop();
      current = undefined;
    },
  };
}
