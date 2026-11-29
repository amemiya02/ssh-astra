import { describe, expect, it } from "vitest";
import type { ArchiveTools } from "@/lib/ipc/files";
import { compressFormats, compressTools, extractTarget, missingTool } from "./archive-formats";

const all: ArchiveTools = {
  tar: true, gzip: true, zip: true, unzip: true, bzip2: true, xz: true, zstd: true, mktemp: true, link: true,
};

describe("extractTarget", () => {
  it("expands tar archives of every compression into a folder", () => {
    for (const [name, folder] of [
      ["a.tar", "a"], ["b.tar.gz", "b"], ["c.TGZ", "c"], ["d.tar.bz2", "d"], ["e.tbz2", "e"],
      ["f.tbz", "f"], ["g.tar.xz", "g"], ["h.txz", "h"], ["i.tar.zst", "i"], ["j.tzst", "j"], ["k.zip", "k"],
    ] as const) {
      expect(extractTarget(name)).toMatchObject({ kind: "folder", name: folder });
    }
  });

  it("decompresses a single compressed file beside it", () => {
    expect(extractTarget("log.txt.gz")).toMatchObject({ kind: "file", name: "log.txt" });
    expect(extractTarget("dump.sql.bz2")).toMatchObject({ kind: "file", name: "dump.sql" });
    expect(extractTarget("data.xz")).toMatchObject({ kind: "file", name: "data" });
    expect(extractTarget("data.zst")).toMatchObject({ kind: "file", name: "data" });
  });

  it("says which tools the Host needs", () => {
    expect(extractTarget("a.tar.xz")?.tools).toEqual(["tar", "xz", "mktemp"]);
    expect(extractTarget("a.tar")?.tools).toEqual(["tar"]);
    expect(extractTarget("a.zip")?.tools).toEqual(["unzip", "mktemp"]);
    expect(extractTarget("a.zst")?.tools).toEqual(["zstd", "mktemp", "link"]);
  });

  it("refuses other names and empty results", () => {
    for (const name of ["a.7z", "a.rar", "plain", ".tar.gz", ".gz", "..zip"]) expect(extractTarget(name)).toBeNull();
  });
});

describe("compress formats", () => {
  it("makes tar.gz or zip", () => {
    expect(compressFormats).toEqual(["tar.gz", "zip"]);
    expect(compressTools("zip")).toEqual(["zip", "mktemp", "link"]);
    expect(compressTools("tar.gz")).toEqual(["tar", "gzip", "mktemp", "link"]);
  });
});

describe("missingTool", () => {
  it("names the first tool the Host lacks", () => {
    expect(missingTool(["tar", "zstd", "mktemp"], { ...all, zstd: false })).toBe("zstd");
    expect(missingTool(["zip", "mktemp", "link"], all)).toBeNull();
  });

  it("allows everything while the tools are unknown", () => {
    expect(missingTool(["zip"], null)).toBeNull();
  });
});
