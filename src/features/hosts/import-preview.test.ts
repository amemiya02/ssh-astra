import { describe, expect, it } from "vitest";
import type { ImportCandidate } from "@/lib/ipc/hosts";
import { defaultSelection, importOutcome, neededJumpHosts } from "./import-preview";

function candidate(index: number, name: string, extra: Partial<ImportCandidate> = {}): ImportCandidate {
  return {
    index, name, address: `${name}.example.test`, port: 22, user: "ops", groupPath: [], identityFile: null,
    jumpHost: null, jumpIndex: null, proxyCommand: null, forwards: 0, status: "new", issues: [], ...extra,
  };
}

// app → gateway → bastion; "old" is a saved name; "dup" repeats "app".
const hosts = [
  candidate(0, "bastion"),
  candidate(1, "gateway", { jumpHost: "bastion", jumpIndex: 0 }),
  candidate(2, "app", { jumpHost: "gateway", jumpIndex: 1 }),
  candidate(3, "old", { status: "nameTaken" }),
  candidate(4, "app", { status: "duplicate" }),
  candidate(5, "linked", { status: "linked" }),
  candidate(6, "via-old", { jumpHost: "old", jumpIndex: 3 }),
];

describe("import preview selection", () => {
  it("checks every entry that can be imported", () => {
    expect([...defaultSelection(hosts)]).toEqual([0, 1, 2, 3, 6]);
  });

  it("brings in the Jump hosts of this source that a checked Host needs, naming who needs them", () => {
    const needed = neededJumpHosts(hosts, new Set([2]));
    expect([...needed.entries()]).toEqual([[1, "app"], [0, "gateway"]]);
    expect(neededJumpHosts(hosts, new Set([0, 1, 2])).size).toBe(0);
  });

  it("leaves a taken Jump host name to the saved Host", () => {
    expect(neededJumpHosts(hosts, new Set([6])).size).toBe(0);
  });

  it("counts what the import would do with each answer for taken names", () => {
    const selected = new Set([2, 3, 4, 5]);
    expect(importOutcome(hosts, selected, "skip")).toEqual({ imported: 3, renamed: 0, skipped: 3 });
    expect(importOutcome(hosts, selected, "rename")).toEqual({ imported: 4, renamed: 1, skipped: 2 });
  });
});
