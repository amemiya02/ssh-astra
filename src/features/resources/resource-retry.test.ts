import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ResourceEvent, ResourceSection, ResourceSnapshot } from "@/lib/ipc/resources";
import type { ResourceInterval } from "./resource-settings";
import { sampleResources, type ResourceStatus } from "./resource-retry";

const snapshot = {} as ResourceSnapshot;

function fakeWatch() {
  const starts: {
    interval: ResourceInterval; sections: readonly ResourceSection[]; emit(event: ResourceEvent): void;
    stop: () => void; setInterval: (i: ResourceInterval) => void; setSections: (s: readonly ResourceSection[]) => void;
  }[] = [];
  const watch = vi.fn((
    _id: number, interval: ResourceInterval, emit: (event: ResourceEvent) => void, sections: readonly ResourceSection[] = [],
  ) => {
    const subscription = { interval, sections, emit, stop: vi.fn(), setInterval: vi.fn(), setSections: vi.fn() };
    starts.push(subscription);
    return subscription;
  });
  return { starts, watch };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("retries a failed sampler after 2, 4, 8, 16 and 32 seconds, then stops and waits for Retry", () => {
  const { starts, watch } = fakeWatch();
  const statuses: ResourceStatus[] = [];
  const sampler = sampleResources(7, 2, (status) => statuses.push(status), watch);
  expect(starts).toHaveLength(1);

  const waits: number[] = [];
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    starts.at(-1)!.emit({ type: "unavailable" });
    expect(starts.at(-1)!.stop).toHaveBeenCalledOnce();
    expect(statuses.at(-1)).toEqual({ type: "retrying", attempt, attempts: 5 });
    const before = starts.length;
    let waited = 0;
    while (starts.length === before) {
      vi.advanceTimersByTime(1000);
      waited += 1000;
    }
    waits.push(waited);
  }
  expect(waits).toEqual([2000, 4000, 8000, 16000, 32000]);

  starts.at(-1)!.emit({ type: "unavailable" });
  expect(statuses.at(-1)).toEqual({ type: "failed" });
  vi.advanceTimersByTime(10 * 60_000);
  expect(starts).toHaveLength(6);

  sampler.retry();
  expect(starts).toHaveLength(7);
  expect(starts[6]!.interval).toBe(2);
  sampler.stop();
});

it("starts the delays over after a snapshot arrives", () => {
  const { starts, watch } = fakeWatch();
  const statuses: ResourceStatus[] = [];
  sampleResources(7, 2, (status) => statuses.push(status), watch);
  starts[0]!.emit({ type: "unavailable" });
  vi.advanceTimersByTime(2000);
  starts[1]!.emit({ type: "unavailable" });
  expect(statuses.at(-1)).toEqual({ type: "retrying", attempt: 2, attempts: 5 });
  vi.advanceTimersByTime(4000);
  starts[2]!.emit({ type: "snapshot", snapshot });
  expect(statuses.at(-1)).toEqual({ type: "snapshot", snapshot });

  starts[2]!.emit({ type: "unavailable" });
  expect(statuses.at(-1)).toEqual({ type: "retrying", attempt: 1, attempts: 5 });
  vi.advanceTimersByTime(1999);
  expect(starts).toHaveLength(3);
  vi.advanceTimersByTime(1);
  expect(starts).toHaveLength(4);
});

it("never retries an unsupported system", () => {
  const { starts, watch } = fakeWatch();
  const statuses: ResourceStatus[] = [];
  sampleResources(7, 2, (status) => statuses.push(status), watch);
  starts[0]!.emit({ type: "unsupported" });
  vi.advanceTimersByTime(60_000);
  expect(starts).toHaveLength(1);
  expect(statuses).toEqual([{ type: "unsupported" }]);
});

it("restarts at the current interval and stops cleanly while waiting", () => {
  const { starts, watch } = fakeWatch();
  const statuses: ResourceStatus[] = [];
  const sampler = sampleResources(7, 2, (status) => statuses.push(status), watch);
  sampler.setInterval(5);
  expect(starts[0]!.setInterval).toHaveBeenCalledExactlyOnceWith(5);
  starts[0]!.emit({ type: "unavailable" });
  sampler.setInterval(1);
  vi.advanceTimersByTime(2000);
  expect(starts[1]!.interval).toBe(1);

  starts[1]!.emit({ type: "unavailable" });
  sampler.stop();
  vi.advanceTimersByTime(60_000);
  expect(starts).toHaveLength(2);
  const count = statuses.length;
  starts[1]!.emit({ type: "snapshot", snapshot });
  expect(statuses).toHaveLength(count);
});

it("asks a new sampler for the sections shown when it retries", () => {
  const { starts, watch } = fakeWatch();
  const sampler = sampleResources(7, 2, () => undefined, watch, ["processes"]);
  expect(starts[0]!.sections).toEqual(["processes"]);
  sampler.setSections([]);
  expect(starts[0]!.setSections).toHaveBeenCalledWith([]);
  starts[0]!.emit({ type: "unavailable" });
  vi.advanceTimersByTime(2000);
  expect(starts).toHaveLength(2);
  expect(starts[1]!.sections).toEqual([]);
  sampler.stop();
});
