import { describe, expect, it } from "vitest";
import { rankPalette, type PaletteEntry } from "./palette-search";

const host = (id: string, title: string, detail = "", recent?: number): PaletteEntry => ({
  id: `host:${id}`,
  group: "hosts",
  title,
  detail,
  recent,
});
const tab = (id: string, title: string): PaletteEntry => ({ id: `tab:${id}`, group: "tabs", title });
const action = (id: string, title: string, keywords: string[] = []): PaletteEntry => ({
  id: `action:${id}`,
  group: "actions",
  title,
  keywords,
});

const ids = (entries: { id: string }[]) => entries.map((e) => e.id);

describe("rankPalette with no query", () => {
  it("lists recent Hosts first, most recent on top, then the other Hosts, then tabs, then actions", () => {
    const entries = [
      action("settings", "Open Settings"),
      host("a", "alpha"),
      tab("1", "Local terminal"),
      host("b", "bravo", "", 1),
      host("c", "charlie"),
      host("d", "delta", "", 0),
    ];
    expect(ids(rankPalette(entries, "  "))).toEqual([
      "host:d",
      "host:b",
      "host:a",
      "host:c",
      "tab:1",
      "action:settings",
    ]);
  });

  it("puts the focused Terminal's recent directories, newest first, between recent and other Hosts", () => {
    const directory = (path: string, recent: number): PaletteEntry => ({ id: `directory:${path}`, group: "directories", title: path, recent });
    const entries = [host("a", "alpha"), directory("/etc", 1), tab("1", "web"), host("b", "bravo", "", 0), directory("/srv", 0)];
    expect(ids(rankPalette(entries, ""))).toEqual(["host:b", "directory:/srv", "directory:/etc", "host:a", "tab:1"]);
  });
});

describe("rankPalette with a query", () => {
  it("drops entries that do not match at all", () => {
    expect(ids(rankPalette([host("a", "alpha"), host("b", "bravo")], "lph"))).toEqual(["host:a"]);
  });

  it("ranks a prefix above a word start above a substring above scattered letters", () => {
    const entries = [
      host("scattered", "p-r-o-d box"), // p..r..o..d
      host("inside", "reproduction"), // "prod" inside a word
      host("word", "eu-prod"), // "prod" at a word start
      host("prefix", "prod-db"), // starts with "prod"
    ];
    expect(ids(rankPalette(entries, "prod"))).toEqual(["host:prefix", "host:word", "host:inside", "host:scattered"]);
  });

  it("prefers tighter scattered matches", () => {
    const entries = [host("loose", "s_x_x_x_t"), host("tight", "sat")];
    expect(ids(rankPalette(entries, "st"))).toEqual(["host:tight", "host:loose"]);
  });

  it("matches a Host's address too, below a match on its name", () => {
    const entries = [host("byAddress", "web", "deploy@db.example.com"), host("byName", "db-primary", "10.0.0.5")];
    expect(ids(rankPalette(entries, "db"))).toEqual(["host:byName", "host:byAddress"]);
  });

  it("finds Host Tags after ordinary matches and reserves tag: for Hosts with that exact Tag", () => {
    const entries = [
      { ...host("byTag", "Gateway", "", 0), tags: ["East Coast"] },
      host("byAddress", "Relay", "east coast.example"),
      host("byName", "East Coast"),
      { ...host("preview", "Preview"), tags: ["East Coast Preview"] },
      tab("1", "tag:East Coast"),
    ];
    expect(ids(rankPalette(entries, "East Coast"))).toEqual([
      "host:byName", "tab:1", "host:byAddress", "host:byTag", "host:preview",
    ]);
    expect(ids(rankPalette(entries, "TAG: east coast"))).toEqual(["host:byTag"]);
    expect(rankPalette(entries, "tag:")).toEqual([]);
  });

  it("finds actions by their keywords", () => {
    const entries = [action("settings", "Open Settings", ["preferences"]), action("local", "New Local terminal")];
    expect(ids(rankPalette(entries, "prefer"))).toEqual(["action:settings"]);
  });

  it("puts the more recent Host first when two match equally well", () => {
    const entries = [host("old", "web-1", "", 3), host("never", "web-2"), host("new", "web-3", "", 0)];
    expect(ids(rankPalette(entries, "web"))).toEqual(["host:new", "host:old", "host:never"]);
  });

  it("is case-insensitive and reports where the title matched, for highlighting", () => {
    const [hit] = rankPalette([tab("1", "Local Terminal")], "TERM");
    expect(hit?.titleMatches).toEqual([6, 7, 8, 9]);
  });
});

const command = (index: number, title: string): PaletteEntry => ({ id: `command:${index}`, group: "commands", title });

describe("rankPalette with a > prefix", () => {
  const entries = [host("a", "alpha"), tab("1", "Settings tab"), action("settings", "Open Settings"), action("local", "New Local terminal"), command(0, "ls")];

  it("lists only actions, in the order they came, when nothing follows it", () => {
    expect(ids(rankPalette(entries, ">"))).toEqual(["action:settings", "action:local"]);
    expect(ids(rankPalette(entries, "  > "))).toEqual(["action:settings", "action:local"]);
  });

  it("searches only actions for what follows it, highlighting the action's title", () => {
    const ranked = rankPalette(entries, ">set");
    expect(ids(ranked)).toEqual(["action:settings"]);
    expect(ranked[0]?.titleMatches).toEqual([5, 6, 7]);
  });
});

describe("rankPalette with an @ prefix", () => {
  const entries = [host("git", "git-server"), action("settings", "Open Settings"), command(2, "git push"), command(1, "ls -la"), command(0, "git status")];

  it("lists only the commands, in the order they came (newest first), when nothing follows it", () => {
    expect(ids(rankPalette(entries, "@"))).toEqual(["command:2", "command:1", "command:0"]);
  });

  it("searches only the commands, the newer first when two match equally well", () => {
    expect(ids(rankPalette(entries, "@ git"))).toEqual(["command:2", "command:0"]);
    expect(ids(rankPalette(entries, "@status"))).toEqual(["command:0"]);
  });

  it("leaves commands out of an ordinary search", () => {
    expect(ids(rankPalette(entries, "git"))).toEqual(["host:git"]);
    expect(ids(rankPalette(entries, ""))).toEqual(["host:git", "action:settings"]);
  });
});

describe("rankPalette and open Hosts", () => {
  it("puts an open Host before an equally good match that is not, ahead of recency", () => {
    const entries = [host("recent", "web-1", "", 0), { ...host("open", "web-2", "", 1), open: true as const }, host("never", "web-3")];
    expect(ids(rankPalette(entries, "web"))).toEqual(["host:open", "host:recent", "host:never"]);
    expect(rankPalette(entries, "web")[0]?.entry.open).toBe(true);
  });

  it("keeps a better match first even when it is not open", () => {
    const entries = [{ ...host("open", "eu-prod", "", 0), open: true as const }, host("closed", "prod-db")];
    expect(ids(rankPalette(entries, "prod"))).toEqual(["host:closed", "host:open"]);
  });

  it("orders Hosts with a Tag the same way", () => {
    const entries = [{ ...host("closed", "a", "", 0), tags: ["web"] }, { ...host("open", "b", "", 1), tags: ["web"], open: true as const }];
    expect(ids(rankPalette(entries, "tag:web"))).toEqual(["host:open", "host:closed"]);
  });

  it("does not reorder the list shown with no query", () => {
    const entries = [host("recent", "web-1", "", 0), { ...host("open", "web-2"), open: true as const }];
    expect(ids(rankPalette(entries, ""))).toEqual(["host:recent", "host:open"]);
  });
});
