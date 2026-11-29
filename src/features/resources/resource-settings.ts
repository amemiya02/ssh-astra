import type { ResourceSection } from "@/lib/ipc/resources";
import { defineSection } from "@/lib/storage";

export const resourceIntervals = [1, 2, 5] as const;
export type ResourceInterval = (typeof resourceIntervals)[number];

/** The optional sections the panel can show, in panel order. */
export const resourceSections: readonly ResourceSection[] = ["processes", "containers", "gpus"];

interface ResourceSettings {
  intervalSeconds: ResourceInterval;
  /** Optional sections the user expanded: only these are sampled. */
  expanded: ResourceSection[];
}

const defaults: ResourceSettings = { intervalSeconds: 2, expanded: [] };

export const resourceSetting = defineSection("resources", defaults, (raw): ResourceSettings => {
  const value = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {};
  const expanded: unknown[] = Array.isArray(value.expanded) ? value.expanded : [];
  return {
    intervalSeconds: resourceIntervals.find((seconds) => seconds === value.intervalSeconds) ?? defaults.intervalSeconds,
    expanded: resourceSections.filter((section) => expanded.includes(section)),
  };
});

/** `expanded` with `section` shown or hidden, in panel order. */
export function withSection(expanded: readonly ResourceSection[], section: ResourceSection, shown: boolean) {
  return resourceSections.filter((each) => each === section ? shown : expanded.includes(each));
}
