import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetDeletedHosts } from "@/features/hosts/host-keyed-settings";
import { hostsStore } from "@/features/hosts/hostsStore";
import type { Host } from "@/lib/ipc/hosts";
import { getSetting, setSetting } from "@/lib/storage";
import {
  createDirectoryVisits,
  forgetDirectoriesOfDeletedHosts,
  maxRecentDirectories,
  noteDirectory,
  recentDirectories,
  recentDirectoriesSetting,
  recentDirectoryDwell,
} from "./recent-directories";

describe("noteDirectory", () => {
  it("puts the newest visit first and lists each directory once", () => {
    let history = noteDirectory({}, "web", "/var/www", 1);
    history = noteDirectory(history, "web", "/etc", 2);
    history = noteDirectory(history, "web", "/var/www/", 3);
    expect(recentDirectories(history, "web")).toEqual(["/var/www", "/etc"]);
  });

  it("keeps each Host's list apart", () => {
    const history = noteDirectory(noteDirectory({}, "web", "/srv", 1), "db", "/data", 2);
    expect(recentDirectories(history, "web")).toEqual(["/srv"]);
    expect(recentDirectories(history, "db")).toEqual(["/data"]);
    expect(recentDirectories(history, "other")).toEqual([]);
  });

  it("keeps only the most recent directories of a Host", () => {
    const history = Array.from({ length: 30 }, (_, i) => `/d${i}`)
      .reduce((visits, path, i) => noteDirectory(visits, "web", path, i), {});
    const paths = recentDirectories(history, "web");
    expect(paths).toHaveLength(20);
    expect(maxRecentDirectories).toBe(20);
    expect(paths[0]).toBe("/d29");
    expect(paths[19]).toBe("/d10");
  });

  it("keeps the root directory as it is", () => {
    expect(recentDirectories(noteDirectory({}, "web", "/", 1), "web")).toEqual(["/"]);
  });
});

describe("recentDirectoriesSetting", () => {
  it("repairs whatever the settings file holds, newest first", () => {
    expect(recentDirectoriesSetting.parse(undefined)).toEqual({});
    expect(recentDirectoriesSetting.parse("nope")).toEqual({});
    expect(recentDirectoriesSetting.parse({
      web: [{ path: "/a", at: 1 }, { path: "/b", at: 5 }, { path: "/a/", at: 3 }, { path: 7, at: 2 }, "junk", { path: "", at: 9 }],
      db: "nope",
      empty: [],
    })).toEqual({ web: [{ path: "/b", at: 5 }, { path: "/a", at: 3 }] });
  });
});

describe("forgetDeletedHosts", () => {
  it("drops the directories of Hosts that no longer exist", () => {
    const history = noteDirectory(noteDirectory({}, "web", "/srv", 1), "gone", "/tmp", 2);
    expect(forgetDeletedHosts(history, new Set(["web"]))).toEqual({ web: [{ path: "/srv", at: 1 }] });
  });

  it("returns the same object when nothing goes", () => {
    const history = noteDirectory({}, "web", "/srv", 1);
    expect(forgetDeletedHosts(history, new Set(["web", "db"]))).toBe(history);
  });
});

const savedHost = (id: string) => ({ id, name: id, address: `${id}.lan`, user: "me", port: 22 }) as unknown as Host;

describe("forgetDirectoriesOfDeletedHosts", () => {
  it("clears a Host's directories once it is deleted, but not while the Host list is still loading", () => {
    hostsStore.setState({ tree: { hosts: [], groups: [] }, status: "loading" });
    setSetting(recentDirectoriesSetting, noteDirectory(noteDirectory({}, "web", "/srv", 1), "db", "/data", 2));
    const stop = forgetDirectoriesOfDeletedHosts(hostsStore);
    try {
      expect(Object.keys(getSetting(recentDirectoriesSetting))).toEqual(["web", "db"]);
      hostsStore.setState({ tree: { hosts: [savedHost("web"), savedHost("db")], groups: [] }, status: "ready" });
      expect(Object.keys(getSetting(recentDirectoriesSetting))).toEqual(["web", "db"]);
      hostsStore.setState({ tree: { hosts: [savedHost("web")], groups: [] } });
      expect(recentDirectories(getSetting(recentDirectoriesSetting), "db")).toEqual([]);
      expect(recentDirectories(getSetting(recentDirectoriesSetting), "web")).toEqual(["/srv"]);
    } finally {
      stop();
    }
  });
});

describe("createDirectoryVisits", () => {
  beforeEach(() => {
    hostsStore.setState({ tree: { hosts: [savedHost("web")], groups: [] }, status: "ready" });
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    setSetting(recentDirectoriesSetting, {});
  });
  afterEach(() => vi.useRealTimers());

  const recorded = (hostId: string) => recentDirectories(getSetting(recentDirectoriesSetting), hostId);

  it("records a directory once the shell has stayed there a short while", () => {
    const visits = createDirectoryVisits();
    visits.report("pane", { id: "web" }, "/srv");
    vi.advanceTimersByTime(recentDirectoryDwell - 1);
    expect(recorded("web")).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(recorded("web")).toEqual(["/srv"]);
  });

  it("does not record a directory the shell only passed through", () => {
    const visits = createDirectoryVisits();
    visits.report("pane", { id: "web" }, "/a");
    vi.advanceTimersByTime(recentDirectoryDwell / 2);
    visits.report("pane", { id: "web" }, "/b");
    vi.advanceTimersByTime(recentDirectoryDwell);
    expect(recorded("web")).toEqual(["/b"]);
  });

  it("keeps counting while the shell reports the same directory again", () => {
    const visits = createDirectoryVisits();
    visits.report("pane", { id: "web" }, "/srv");
    vi.advanceTimersByTime(recentDirectoryDwell / 2);
    visits.report("pane", { id: "web" }, "/srv");
    vi.advanceTimersByTime(recentDirectoryDwell / 2);
    expect(recorded("web")).toEqual(["/srv"]);
  });

  it("records nothing once the Terminal goes away", () => {
    const visits = createDirectoryVisits();
    visits.report("pane", { id: "web" }, "/srv");
    visits.leave("pane");
    vi.advanceTimersByTime(recentDirectoryDwell);
    expect(recorded("web")).toEqual([]);
  });

  it("does not bring back a Host deleted while its shell stayed", () => {
    const visits = createDirectoryVisits();
    visits.report("pane", { id: "web" }, "/srv");
    hostsStore.setState({ tree: { hosts: [], groups: [] } });
    vi.advanceTimersByTime(recentDirectoryDwell);
    expect(getSetting(recentDirectoriesSetting)).toEqual({});
  });

  it("never records a Temporary Host", () => {
    const visits = createDirectoryVisits();
    visits.report("pane", { id: "temp", temporary: true }, "/srv");
    vi.advanceTimersByTime(recentDirectoryDwell);
    expect(getSetting(recentDirectoriesSetting)).toEqual({});
  });
});
