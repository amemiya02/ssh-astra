import { expect, it } from "vitest";
import type { ProcessUsage } from "@/lib/ipc/resources";
import { firstOrder, processRows, toggleOrder } from "./process-list";

const process = (pid: number, user: string, cpuPercent: number | null, memory: number, command: string): ProcessUsage =>
  ({ pid, user, cpuPercent, memory, command });

const processes = [
  process(1, "root", 0, 9_000, "/sbin/init"),
  process(812, "postgres", 12.5, 250_000, "postgres: checkpointer"),
  process(4410, "deploy", 150, 400_000, "node /srv/App/server.js"),
  process(4502, "deploy", null, 400, "sleep 600"),
  process(77, "Deploy", 12.5, 1_000, "nginx: worker"),
];

const pids = (rows: readonly ProcessUsage[]) => rows.map(({ pid }) => pid);

it("shows the busiest processes first, those not yet measured last", () => {
  const { rows, matched } = processRows(processes, "", firstOrder);
  expect(pids(rows)).toEqual([4410, 77, 812, 1, 4502]);
  expect(matched).toBe(5);
});

it("sorts by memory, process id, user or command, and flips on a second click", () => {
  expect(pids(processRows(processes, "", { key: "memory", descending: true }).rows)).toEqual([4410, 812, 1, 77, 4502]);
  const byPid = toggleOrder(firstOrder, "pid");
  expect(byPid).toEqual({ key: "pid", descending: false });
  expect(pids(processRows(processes, "", byPid).rows)).toEqual([1, 77, 812, 4410, 4502]);
  expect(toggleOrder(byPid, "pid")).toEqual({ key: "pid", descending: true });
  expect(toggleOrder(byPid, "cpu")).toEqual({ key: "cpu", descending: true });
  expect(pids(processRows(processes, "", { key: "user", descending: false }).rows)).toEqual([77, 4410, 4502, 812, 1]);
  expect(pids(processRows(processes, "", { key: "command", descending: false }).rows)).toEqual([1, 77, 4410, 812, 4502]);
});

it("finds processes by command, user or process id in any case, and caps what it shows", () => {
  expect(pids(processRows(processes, "  app ", firstOrder).rows)).toEqual([4410]);
  expect(pids(processRows(processes, "DEPLOY", firstOrder).rows)).toEqual([4410, 77, 4502]);
  expect(pids(processRows(processes, "441", firstOrder).rows)).toEqual([4410]);
  const many = processRows(processes, "", firstOrder, 2);
  expect(pids(many.rows)).toEqual([4410, 77]);
  expect(many.matched).toBe(5);
});
