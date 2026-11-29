import type { ImportFormat } from "@/lib/ipc/hosts";

/** How a source is chosen, as the core's `SourceLayout` says. */
export type SourceLayout = "file" | "folder";

/**
 * Every app Hosts import from, in the order the choices list them. A new source is one entry here
 * plus its `hosts.import.<kind>` copy (`name`, `help`, `title`, `nothing`, `error`).
 */
export const importFormats: readonly { kind: ImportFormat; layout: SourceLayout }[] = [
  { kind: "csv", layout: "file" },
  { kind: "putty", layout: "file" },
  { kind: "mobaxterm", layout: "file" },
  { kind: "windterm", layout: "file" },
  { kind: "electerm", layout: "file" },
  { kind: "xshell", layout: "folder" },
  { kind: "securecrt", layout: "folder" },
  { kind: "finalshell", layout: "folder" },
];

export function formatsWithLayout(layout: SourceLayout): ImportFormat[] {
  return importFormats.filter((format) => format.layout === layout).map((format) => format.kind);
}

export function layoutOf(kind: ImportFormat): SourceLayout {
  return importFormats.find((format) => format.kind === kind)!.layout;
}

/** The last part of a chosen path, to name it in copy. */
export function pathName(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || path;
}
