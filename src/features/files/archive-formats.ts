import type { ArchiveTools } from "@/lib/ipc/files";

/** A program the archive operations run on the Host (`ArchiveTools` in the core). */
export type ArchiveTool = keyof ArchiveTools;

/** The formats Compress can make, by the new archive's extension. */
export const compressFormats = ["tar.gz", "zip"] as const;
export type CompressFormat = (typeof compressFormats)[number];

/** What the core's compress script needs on the Host for `format`. */
export function compressTools(format: CompressFormat): ArchiveTool[] {
  return format === "zip" ? ["zip", "mktemp", "link"] : ["tar", "gzip", "mktemp", "link"];
}

/** What extracting an archive makes: a new folder (tar, zip) or a new file (one compressed file). */
export interface ExtractTarget {
  kind: "folder" | "file";
  /** The new sibling entry's name. */
  name: string;
  tools: ArchiveTool[];
}

// Longer extensions first, so `.tar.gz` wins over `.gz`. Mirrors `UNPACK` in the core's `archive.rs`.
const extractRules: readonly [suffix: string, kind: ExtractTarget["kind"], tools: ArchiveTool[]][] = [
  [".tar.gz", "folder", ["tar", "gzip", "mktemp"]],
  [".tgz", "folder", ["tar", "gzip", "mktemp"]],
  [".tar.bz2", "folder", ["tar", "bzip2", "mktemp"]],
  [".tbz2", "folder", ["tar", "bzip2", "mktemp"]],
  [".tbz", "folder", ["tar", "bzip2", "mktemp"]],
  [".tar.xz", "folder", ["tar", "xz", "mktemp"]],
  [".txz", "folder", ["tar", "xz", "mktemp"]],
  [".tar.zst", "folder", ["tar", "zstd", "mktemp"]],
  [".tzst", "folder", ["tar", "zstd", "mktemp"]],
  [".tar", "folder", ["tar"]],
  [".zip", "folder", ["unzip", "mktemp"]],
  [".gz", "file", ["gzip", "mktemp", "link"]],
  [".bz2", "file", ["bzip2", "mktemp", "link"]],
  [".xz", "file", ["xz", "mktemp", "link"]],
  [".zst", "file", ["zstd", "mktemp", "link"]],
];

/** What Extract would make of `name`; `null` when it is no supported archive. */
export function extractTarget(name: string): ExtractTarget | null {
  const lower = name.toLowerCase();
  const rule = extractRules.find(([suffix]) => lower.endsWith(suffix));
  if (!rule) return null;
  const [suffix, kind, tools] = rule;
  const target = name.slice(0, name.length - suffix.length);
  if (target === "" || target === "." || target === "..") return null;
  return { kind, name: target, tools };
}

/** The first of `needs` the Host lacks; `null` when it has them all or its tools are not known (yet). */
export function missingTool(needs: readonly ArchiveTool[], tools: ArchiveTools | null): ArchiveTool | null {
  if (tools === null) return null;
  return needs.find((tool) => !tools[tool]) ?? null;
}
