import type { ImportCandidate, NameClash } from "@/lib/ipc/hosts";

/**
 * The preview's view of what an import commit does (`sshastra_core::hosts`
 * `Plan::included` decides it; these mirror it for display).
 */

/** Entries the user may check: duplicates and Hosts already linked to the OpenSSH config never import. */
export function checkable(candidate: ImportCandidate): boolean {
  return candidate.status === "new" || candidate.status === "nameTaken";
}

/** The entries checked when a preview opens. */
export function defaultSelection(hosts: readonly ImportCandidate[]): Set<number> {
  return new Set(hosts.filter(checkable).map((host) => host.index));
}

/**
 * Unchecked entries of this source that a checked Host needs as its Jump host (directly or through
 * another one), each with the name of the Host that needs it. A Jump host whose name a saved Host
 * has is left to that Host.
 */
export function neededJumpHosts(hosts: readonly ImportCandidate[], selected: ReadonlySet<number>): Map<number, string> {
  const needed = new Map<number, string>();
  const pending = [...selected].filter((index) => hosts[index] !== undefined && checkable(hosts[index]));
  while (pending.length > 0) {
    const host = hosts[pending.pop()!]!;
    const jump = host.jumpIndex === null ? undefined : hosts[host.jumpIndex];
    if (!jump || jump.status !== "new" || selected.has(jump.index) || needed.has(jump.index)) continue;
    needed.set(jump.index, host.name);
    pending.push(jump.index);
  }
  return needed;
}

export interface ImportOutcome {
  imported: number;
  /** Imported under a numbered name. */
  renamed: number;
  /** Checked but left out. */
  skipped: number;
}

export function importOutcome(
  hosts: readonly ImportCandidate[],
  selected: ReadonlySet<number>,
  clash: NameClash,
): ImportOutcome {
  const outcome: ImportOutcome = { imported: neededJumpHosts(hosts, selected).size, renamed: 0, skipped: 0 };
  for (const index of selected) {
    const host = hosts[index];
    if (!host) continue;
    if (host.status === "new") outcome.imported += 1;
    else if (host.status === "nameTaken" && clash === "rename") {
      outcome.imported += 1;
      outcome.renamed += 1;
    } else outcome.skipped += 1;
  }
  return outcome;
}
