import type { KnockPort } from "@/lib/ipc/hosts";

/** The most ports one sequence knocks on (core `MAX_KNOCK_PORTS`). */
export const maxKnockPorts = 16;
/** The longest wait after each knock, in milliseconds (core `MAX_KNOCK_DELAY_MS`). */
export const maxKnockDelayMs = 5000;
/** The wait after each knock when none is typed (core `DEFAULT_KNOCK_DELAY_MS`). */
export const defaultKnockDelayMs = 200;

const knockPattern = /^(\d{1,5})(?:\/(tcp|udp))?$/i;

/**
 * The knocking ports typed as `7001, 7002/udp 7003` (commas or spaces; TCP unless `/udp`), in order.
 * Blank is none; `null` when a port is not 1–65535, a protocol is unknown, or there are more than `maxKnockPorts`.
 */
export function parseKnockPorts(text: string): KnockPort[] | null {
  const ports: KnockPort[] = [];
  for (const item of text.split(/[\s,]+/).filter(Boolean)) {
    const match = knockPattern.exec(item);
    const port = match ? Number(match[1]) : NaN;
    if (!match || !(port >= 1 && port <= 65535)) return null;
    ports.push({ port, protocol: match[2]?.toLowerCase() === "udp" ? "udp" : "tcp" });
  }
  return ports.length <= maxKnockPorts ? ports : null;
}

/** The ports as `parseKnockPorts` reads them back. */
export function formatKnockPorts(ports: readonly KnockPort[]): string {
  return ports.map(({ port, protocol }) => (protocol === "udp" ? `${port}/udp` : String(port))).join(", ");
}
