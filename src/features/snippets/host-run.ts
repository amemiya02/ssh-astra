import { groupHosts } from "@/features/hosts/hostTree";
import { hasHostTag } from "@/features/hosts/host-tags";
import type { CommandError } from "@/lib/ipc/connect";
import type { HostRunMessage } from "@/lib/ipc/host-run";
import type { GroupId, Host, HostId, HostTree } from "@/lib/ipc/hosts";
import type { Snippet } from "@/lib/ipc/snippets";
import type { SnippetShell } from "./snippet-escape";
import { visibleOnHost } from "./snippet-library";
import { parseSnippet, type SecretRange, type SnippetContext, type SnippetField } from "./snippet-template";

/**
 * A single-step Snippet run on several Hosts without a Terminal (pure): which Hosts it goes to,
 * each Host's command, and the results as they come in. The run itself is `runOnHosts`.
 */

/** Where a run goes: the checked Hosts, every Host in a Group (nested ones too), or every Host with a Tag. */
export type HostRunScope =
  | { kind: "hosts"; ids: readonly HostId[] }
  | { kind: "group"; groupId: GroupId }
  | { kind: "tag"; tag: string };

/** The Hosts of `scope` the Snippet is shown for, in Host list order. */
export function hostRunTargets(tree: HostTree, scope: HostRunScope, snippet: Snippet): Host[] {
  const hosts = (() => {
    switch (scope.kind) {
      case "hosts": {
        const checked = new Set(scope.ids);
        return tree.hosts.filter((host) => checked.has(host.id));
      }
      case "group": return groupHosts(tree, scope.groupId);
      case "tag": return tree.hosts.filter((host) => hasHostTag(host.tags, scope.tag));
    }
  })();
  return hosts.filter((host) => visibleOnHost(snippet, host.id));
}

/** One Host's command; `secrets` marks the secret values in it. */
export interface HostCommand {
  hostId: HostId;
  text: string;
  secrets: SecretRange[];
}

/** Every Host's command, plus the first one's text for the questions about dangerous commands. */
export interface HostRunExpansion {
  text: string;
  secrets: SecretRange[];
  runs: HostCommand[];
}

const hostContext = (host: Host, context: SnippetContext): SnippetContext => ({ ...context, address: host.address, user: host.user });

/**
 * The Snippet's variables, asked once for every Host; `${@address}` and `${@user}` are each Host's
 * own (a value typed for `@user` goes to the Hosts that have none). Values are quoted for an
 * unknown shell, as for any remote Terminal. The dangerous commands are the same on every Host
 * (values are quoted, so they add none), so the first Host's text stands for all.
 */
export function hostRunTemplate(command: string, hosts: readonly Host[]) {
  const template = parseSnippet(command);
  return {
    uses: template.uses,
    fields(supplied: SnippetContext): SnippetField[] {
      const fields = new Map<string, SnippetField>();
      for (const host of hosts) {
        for (const field of template.fields(hostContext(host, supplied))) if (!fields.has(field.name)) fields.set(field.name, field);
      }
      return [...fields.values()];
    },
    expand(values: ReadonlyMap<string, string>, { shell, context }: { shell: SnippetShell; context: SnippetContext }):
      HostRunExpansion | { missing: string[] } | { unsafe: string[] } {
      const runs: HostCommand[] = [];
      for (const host of hosts) {
        const expanded = template.expand(values, { shell, context: hostContext(host, context) });
        if (!("text" in expanded)) return expanded;
        runs.push({ hostId: host.id, text: expanded.text, secrets: expanded.secrets });
      }
      const [first] = runs;
      return { text: first?.text ?? "", secrets: first?.secrets ?? [], runs };
    },
  };
}

/** One Host's line in the results. */
export type HostRunRow = { host: Host } & (
  | { state: "waiting" | "connecting" | "running" }
  | { state: "finished"; exitCode: number; stdout: string; stderr: string }
  | { state: "failed"; error: CommandError }
);

export function hostRunRows(hosts: readonly Host[]): HostRunRow[] {
  return hosts.map((host) => ({ host, state: "waiting" }));
}

export function applyHostRunMessage(rows: readonly HostRunRow[], message: HostRunMessage): HostRunRow[] {
  const index = rows.findIndex((row) => row.host.id === message.hostId);
  if (index < 0) return rows as HostRunRow[];
  const { host } = rows[index]!;
  const row: HostRunRow = message.type === "connecting" || message.type === "running" ? { host, state: message.type }
    : message.type === "finished"
      ? { host, state: "finished", exitCode: message.exitCode, stdout: message.stdout, stderr: message.stderr }
      : { host, state: "failed", error: message.error };
  return rows.map((other, at) => at === index ? row : other);
}

/** `succeeded`: exited with 0; `failed`: any other exit code, or no result. */
export function hostRunSummary(rows: readonly HostRunRow[]) {
  const done = rows.filter((row) => row.state === "finished" || row.state === "failed");
  const succeeded = done.filter((row) => row.state === "finished" && row.exitCode === 0).length;
  return { total: rows.length, done: done.length, succeeded, failed: done.length - succeeded };
}

/** A Host's output and errors as one text, without a final line break. */
export function hostRunOutput(row: HostRunRow): string {
  if (row.state !== "finished") return "";
  const between = row.stdout && row.stderr && !row.stdout.endsWith("\n") ? "\n" : "";
  return (row.stdout + between + row.stderr).replace(/\r?\n$/, "");
}

/** Every Host's result for the clipboard: `heading` (name, address, exit code or reason), then its output. */
export function hostRunReport(rows: readonly HostRunRow[], heading: (row: HostRunRow) => string): string {
  return rows.map((row) => [heading(row), hostRunOutput(row)].filter(Boolean).join("\n")).join("\n\n");
}
