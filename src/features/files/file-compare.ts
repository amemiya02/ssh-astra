import { createStore } from "zustand/vanilla";
import { readCommandError, type CommandError } from "@/lib/ipc/connect";
import { looksBinary, maxPreviewSize } from "./filePreview";
import { compareTexts, type TextComparison } from "./text-diff";

/** Where a compared file lives: this computer, or a Host (named through privacy mode when shown). */
export type ComparePlace =
  | { kind: "local" }
  | { kind: "host"; host: { name: string; address?: string; temporary?: boolean } };

/** One side of a comparison: a file in a File panel (or an SFTP tab column) and how to read it. */
export interface CompareFile {
  place: ComparePlace;
  path: string;
  name: string;
  /** Bytes as listed, `null` when unknown (a link). */
  size: number | null;
  /** The panel it was chosen in: the same `path` in another panel may be another machine's file. */
  source: object;
  /** Through the File panel's own read (`files_read`, the preview's), which refuses past `maxPreviewSize`. */
  read(): Promise<Uint8Array>;
}

export type CompareSide = "left" | "right";

/** What the comparison view shows. */
export type ComparisonState =
  | { state: "loading" }
  | { state: "ready"; comparison: TextComparison }
  /** Over `maxPreviewSize`, the read limit: never read. */
  | { state: "tooLarge"; side: CompareSide }
  /** A NUL byte near the start: not text. */
  | { state: "binary"; side: CompareSide }
  | { state: "failed"; side: CompareSide; error: CommandError };

export const sameFile = (a: CompareFile, b: CompareFile) => a.source === b.source && a.path === b.path;

/** Reads both files and compares them, or says which one cannot be compared and why. */
export async function loadComparison(left: CompareFile, right: CompareFile): Promise<ComparisonState> {
  const sides = [["left", left], ["right", right]] as const;
  for (const [side, file] of sides) {
    if (file.size !== null && file.size > maxPreviewSize) return { state: "tooLarge", side };
  }
  const reads = await Promise.allSettled([left.read(), right.read()]);
  const texts: string[] = [];
  for (const [index, [side]] of sides.entries()) {
    const read = reads[index]!;
    if (read.status === "rejected") {
      const error = readCommandError(read.reason);
      return error.kind === "tooLarge" ? { state: "tooLarge", side } : { state: "failed", side, error };
    }
    if (looksBinary(read.value)) return { state: "binary", side };
    texts.push(new TextDecoder().decode(read.value));
  }
  return { state: "ready", comparison: compareTexts(texts[0]!, texts[1]!) };
}

export interface FileCompareState {
  /** The file chosen with "Select for compare", waiting for a second one (in memory, per Window). */
  marked: CompareFile | null;
  /** The comparison on screen. */
  shown: { left: CompareFile; right: CompareFile } | null;
  mark(file: CompareFile): void;
  compare(left: CompareFile, right: CompareFile): void;
  /** Shows the comparison the other way round. */
  swap(): void;
  close(): void;
}

export function createFileCompareStore() {
  return createStore<FileCompareState>()((set, get) => ({
    marked: null,
    shown: null,
    mark: (marked) => set({ marked }),
    compare: (left, right) => set({ shown: { left, right } }),
    swap() {
      const { shown } = get();
      if (shown) set({ shown: { left: shown.right, right: shown.left } });
    },
    close: () => set({ shown: null }),
  }));
}

/** This Window's comparisons: File panels and SFTP tabs start them, `FileCompareDialog` shows them. */
export const fileCompare = createFileCompareStore();
