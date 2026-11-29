import { describe, expect, it } from "vitest";
import type { Group, Host, HostTree } from "@/lib/ipc/hosts";
import type { Snippet } from "@/lib/ipc/snippets";
import { applyHostRunMessage, hostRunReport, hostRunRows, hostRunSummary, hostRunTargets, hostRunTemplate } from "./host-run";

const host = (id: string, groupId: string | null = null, extra: Partial<Host> = {}): Host => ({
  id,
  name: id,
  address: `${id}.example.com`,
  port: 22,
  user: "deploy",
  auth: { type: "password" },
  jumpHost: null,
  groupId,
  forwards: [],
  ...extra,
});
const group = (id: string, parentId: string | null = null): Group => ({ id, name: id, parentId });
const tree: HostTree = {
  groups: [group("prod"), group("web", "prod")],
  hosts: [
    host("a", null, { tags: ["db"] }),
    host("p1", "prod"),
    host("w1", "web", { tags: ["DB", "edge"] }),
    host("b"),
  ],
};
const snippet = (extra: Partial<Snippet> = {}): Snippet =>
  ({ id: "s", name: "Uptime", command: "uptime", group: null, hostIds: [], sendEnter: true, ...extra });
const ids = (hosts: readonly Host[]) => hosts.map((h) => h.id);

describe("hostRunTargets", () => {
  it("takes the checked Hosts in list order, a whole Group with its nested Groups, or every Host with a Tag", () => {
    expect(ids(hostRunTargets(tree, { kind: "hosts", ids: ["b", "a"] }, snippet()))).toEqual(["a", "b"]);
    expect(ids(hostRunTargets(tree, { kind: "group", groupId: "prod" }, snippet()))).toEqual(["w1", "p1"]);
    expect(ids(hostRunTargets(tree, { kind: "tag", tag: "db" }, snippet()))).toEqual(["a", "w1"]);
  });

  it("leaves out Hosts the Snippet is not shown for", () => {
    const limited = snippet({ hostIds: ["w1", "b"] });
    expect(ids(hostRunTargets(tree, { kind: "group", groupId: "prod" }, limited))).toEqual(["w1"]);
    expect(ids(hostRunTargets(tree, { kind: "hosts", ids: ["a", "b"] }, limited))).toEqual(["b"]);
  });
});

describe("hostRunTemplate", () => {
  it("fills each Host's own address and user, and asks the other variables once", () => {
    const hosts = [host("a"), host("b", null, { user: "root" })];
    const template = hostRunTemplate("ping -c ${count:1} ${@address} as ${@user} ${tag}", hosts);

    expect(template.fields({}).map((field) => field.name)).toEqual(["count", "tag"]);
    const expanded = template.expand(new Map([["tag", "two words"]]), { shell: "unknown", context: {} });
    expect("runs" in expanded && expanded.runs).toEqual([
      { hostId: "a", text: "ping -c 1 a.example.com as deploy 'two words'", secrets: [] },
      { hostId: "b", text: "ping -c 1 b.example.com as root 'two words'", secrets: [] },
    ]);
  });

  it("asks for a user once when a Host has none, and keeps the user of the others", () => {
    const hosts = [host("a", null, { user: "" }), host("b")];
    const template = hostRunTemplate("echo ${@user}", hosts);

    expect(template.fields({}).map((field) => field.name)).toEqual(["@user"]);
    expect(template.expand(new Map(), { shell: "unknown", context: {} })).toEqual({ missing: ["@user"] });
    const expanded = template.expand(new Map([["@user", "guest"]]), { shell: "unknown", context: {} });
    expect("runs" in expanded && expanded.runs.map((run) => run.text)).toEqual(["echo guest", "echo deploy"]);
  });

  it("keeps a secret's place in every Host's command, starting it with a space", () => {
    const template = hostRunTemplate("login ${*token}", [host("a"), host("b")]);
    const expanded = template.expand(new Map([["token", "s3cret"]]), { shell: "unknown", context: {} });
    expect("runs" in expanded && expanded.runs).toEqual([
      { hostId: "a", text: " login s3cret", secrets: [[7, 13]] },
      { hostId: "b", text: " login s3cret", secrets: [[7, 13]] },
    ]);
    expect("text" in expanded && expanded.text).toBe(" login s3cret");
  });
});

describe("results", () => {
  const hosts = [host("a"), host("b"), host("c")];

  it("follows each Host from waiting to its exit code or failure", () => {
    let rows = hostRunRows(hosts);
    expect(rows.map((row) => row.state)).toEqual(["waiting", "waiting", "waiting"]);
    rows = applyHostRunMessage(rows, { type: "connecting", hostId: "a" });
    rows = applyHostRunMessage(rows, { type: "running", hostId: "a" });
    expect(rows[0]!.state).toBe("running");
    rows = applyHostRunMessage(rows, { type: "finished", hostId: "a", exitCode: 0, stdout: "up 3 days\n", stderr: "" });
    rows = applyHostRunMessage(rows, { type: "finished", hostId: "b", exitCode: 2, stdout: "", stderr: "no such file\n" });
    rows = applyHostRunMessage(rows, { type: "failed", hostId: "c", error: { kind: "unreachable", message: "cannot reach the host" } });

    expect(rows.map(({ host, ...row }) => ({ id: host.id, ...row }))).toEqual([
      { id: "a", state: "finished", exitCode: 0, stdout: "up 3 days\n", stderr: "" },
      { id: "b", state: "finished", exitCode: 2, stdout: "", stderr: "no such file\n" },
      { id: "c", state: "failed", error: { kind: "unreachable", message: "cannot reach the host" } },
    ]);
    expect(hostRunSummary(rows)).toEqual({ total: 3, done: 3, succeeded: 1, failed: 2 });
  });

  it("ignores a message for a Host that is not in the run", () => {
    const rows = hostRunRows(hosts);
    expect(applyHostRunMessage(rows, { type: "running", hostId: "zz" })).toBe(rows);
  });

  it("copies every Host's result under a heading, output and errors together", () => {
    let rows = hostRunRows(hosts.slice(0, 2));
    rows = applyHostRunMessage(rows, { type: "finished", hostId: "a", exitCode: 0, stdout: "one\ntwo", stderr: "warn\n" });
    rows = applyHostRunMessage(rows, { type: "failed", hostId: "b", error: { kind: "unreachable", message: "gone" } });

    expect(hostRunReport(rows, (row) => `## ${row.host.name}: ${row.state}`)).toBe("## a: finished\none\ntwo\nwarn\n\n## b: failed");
  });
});
