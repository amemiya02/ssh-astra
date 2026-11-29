import type { ProcessUsage } from "@/lib/ipc/resources";

export type ProcessSortKey = "cpu" | "memory" | "pid" | "user" | "command";
export interface ProcessOrder { key: ProcessSortKey; descending: boolean }

/** The busiest first. */
export const firstOrder: ProcessOrder = { key: "cpu", descending: true };

/** Rows drawn at most; search and sorting still see every process. */
export const shownProcessLimit = 100;

/** A click on a column: the same column flips, another starts with its natural direction. */
export function toggleOrder(order: ProcessOrder, key: ProcessSortKey): ProcessOrder {
  if (order.key === key) return { key, descending: !order.descending };
  return { key, descending: key === "cpu" || key === "memory" };
}

const text = (value: string) => value.toLowerCase();

function compare(a: ProcessUsage, b: ProcessUsage, key: ProcessSortKey): number {
  switch (key) {
    case "cpu": return (a.cpuPercent ?? -1) - (b.cpuPercent ?? -1);
    case "memory": return a.memory - b.memory;
    case "pid": return a.pid - b.pid;
    case "user": return text(a.user) < text(b.user) ? -1 : text(a.user) > text(b.user) ? 1 : 0;
    case "command": return text(a.command) < text(b.command) ? -1 : text(a.command) > text(b.command) ? 1 : 0;
  }
}

/**
 * The processes matching `query` (a substring of the command or user, or of
 * the process id, in any case), in `order` with ties by process id, cut to
 * `limit`; `matched` counts them all. A process not measured yet sorts as the
 * least busy.
 */
export function processRows(
  processes: readonly ProcessUsage[],
  query: string,
  order: ProcessOrder,
  limit = shownProcessLimit,
): { rows: ProcessUsage[]; matched: number } {
  const needle = text(query.trim());
  const matching = needle
    ? processes.filter(({ pid, user, command }) =>
      text(command).includes(needle) || text(user).includes(needle) || String(pid).includes(needle))
    : [...processes];
  const direction = order.descending ? -1 : 1;
  matching.sort((a, b) => {
    const unmeasured = order.key === "cpu" && (a.cpuPercent === null) !== (b.cpuPercent === null);
    if (unmeasured) return a.cpuPercent === null ? 1 : -1;
    return direction * compare(a, b, order.key) || a.pid - b.pid;
  });
  return { rows: matching.slice(0, limit), matched: matching.length };
}
