import { afterEach, beforeEach, expect, it } from "vitest";
import { hostsStore } from "@/features/hosts/hostsStore";
import type { Host } from "@/lib/ipc/hosts";
import { getSetting, setSetting } from "@/lib/storage";
import {
  forgetIgnoredPortsOfDeletedHosts,
  ignoredListeningPortsSetting,
  ignoredPorts,
  noteListeningPorts,
  portsSeen,
  setPortIgnored,
} from "./listeningPortMarks";

it("marks nothing on the first look: every port then is already there", () => {
  const first = noteListeningPorts(undefined, [22, 5432]);
  expect([...first.fresh]).toEqual([]);
  expect([...first.seen].sort()).toEqual([22, 5432]);
});

it("marks a port that appears after the first look until it stops listening", () => {
  let marks = noteListeningPorts(undefined, [22]);
  marks = noteListeningPorts(marks, [22, 8080]);
  expect([...marks.fresh]).toEqual([8080]);
  marks = noteListeningPorts(marks, [22, 8080, 3000]);
  expect([...marks.fresh].sort()).toEqual([3000, 8080]);
  marks = noteListeningPorts(marks, [22, 3000]);
  expect([...marks.fresh]).toEqual([3000]);
});

it("does not mark a port that comes back, such as a restarted service", () => {
  let marks = noteListeningPorts(undefined, [22, 5432]);
  marks = noteListeningPorts(marks, [22]);
  marks = noteListeningPorts(marks, [22, 5432]);
  expect([...marks.fresh]).toEqual([]);
});

it("clears the marks once they were seen, and marks only ports new after that", () => {
  let marks = noteListeningPorts(noteListeningPorts(undefined, [22]), [22, 8080]);
  marks = portsSeen(marks);
  expect([...marks.fresh]).toEqual([]);
  marks = noteListeningPorts(marks, [22, 8080, 9090]);
  expect([...marks.fresh]).toEqual([9090]);
});

const host = (id: string) => ({ id, name: id, address: `${id}.lan`, user: "me", port: 22 }) as unknown as Host;

beforeEach(() => setSetting(ignoredListeningPortsSetting, {}));
afterEach(() => setSetting(ignoredListeningPortsSetting, {}));

it("keeps each Host's ignored ports apart, sorted and once each", () => {
  let ignored = setPortIgnored({}, "web", 8080, true);
  ignored = setPortIgnored(ignored, "web", 22, true);
  ignored = setPortIgnored(ignored, "web", 8080, true);
  ignored = setPortIgnored(ignored, "db", 5432, true);
  expect(ignoredPorts(ignored, "web")).toEqual([22, 8080]);
  expect(ignoredPorts(ignored, "db")).toEqual([5432]);
  expect(ignoredPorts(ignored, "other")).toEqual([]);

  ignored = setPortIgnored(ignored, "web", 22, false);
  ignored = setPortIgnored(ignored, "db", 5432, false);
  expect(ignored).toEqual({ web: [8080] });
});

it("repairs a stored ignore list", () => {
  expect(ignoredListeningPortsSetting.parse({ web: [8080, 22, 22, 0, 70000, 1.5, "80"], db: "x", gone: [] }))
    .toEqual({ web: [22, 8080] });
  expect(ignoredListeningPortsSetting.parse(null)).toEqual({});
  expect(ignoredListeningPortsSetting.parse([1])).toEqual({});
});

it("forgets a Host's ignored ports once the Host is deleted, not while the list loads", () => {
  hostsStore.setState({ tree: { hosts: [], groups: [] }, status: "loading" });
  setSetting(ignoredListeningPortsSetting, { web: [8080], db: [5432] });
  const stop = forgetIgnoredPortsOfDeletedHosts(hostsStore);
  try {
    expect(getSetting(ignoredListeningPortsSetting)).toEqual({ web: [8080], db: [5432] });
    hostsStore.setState({ tree: { hosts: [host("web"), host("db")], groups: [] }, status: "ready" });
    expect(getSetting(ignoredListeningPortsSetting)).toEqual({ web: [8080], db: [5432] });
    hostsStore.setState({ tree: { hosts: [host("web")], groups: [] } });
    expect(getSetting(ignoredListeningPortsSetting)).toEqual({ web: [8080] });
  } finally {
    stop();
  }
});
