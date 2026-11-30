import type { DisconnectImpact } from "@/lib/ipc/terminal";

/** Whether ending the Connection drops anything besides the Terminal that asks. */
export function disconnectDropsMore(impact: DisconnectImpact): boolean {
  return impact.otherTerminals > 0 || impact.forwards > 0 || impact.held;
}
