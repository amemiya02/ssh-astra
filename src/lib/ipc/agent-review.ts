import { invoke } from "@tauri-apps/api/core";
import type { DiffRow, LineEndings } from "@/features/files/text-diff";
import type { TerminalId } from "./terminal";

interface ReviewTarget {
  id: number;
  terminalId: TerminalId;
  host: string;
}

export type AgentReviewRequest = ReviewTarget & (
  | { kind: "command"; promptId: number; command: string }
  | { kind: "fileWrite"; path: string; preview: WritePreview }
);

/** One side of a file write: its size and lowercase hex SHA-256. */
export interface FileSummary {
  size: number;
  sha256: string;
}

/**
 * What the core shows before a file write: a unified diff (unchanged runs already folded), or for
 * a binary file or one too large to read, only `current` and `proposed`.
 */
export interface WritePreview {
  /** `null` when the write creates the file. */
  current: FileSummary | null;
  proposed: FileSummary;
  body:
    | {
      kind: "diff";
      rows: DiffRow[];
      added: number;
      removed: number;
      identical: boolean;
      approximate: boolean;
      lineEndings: { left: LineEndings; right: LineEndings };
      finalNewline: { left: boolean; right: boolean };
    }
    /** Either side is not UTF-8 text. */
    | { kind: "binary" };
  /** The path the write goes to when the requested one is a link to it. */
  writesTo?: string;
}

export type AgentReviewChoice = "copy" | "approve" | "reject" | "unavailable";
export type AgentReviewOutcome =
  | "copied" | "written" | "rejected" | "unavailable" | "timedOut"
  | "clipboardUnavailable" | "writeFailed" | "writeUnconfirmed" | "fileChanged";

export function answerAgentReview(id: number, choice: AgentReviewChoice): Promise<AgentReviewOutcome> {
  return invoke("terminal_agent_review_answer", { id, choice });
}
