import { Channel, invoke } from "@tauri-apps/api/core";
import type { HostId } from "./hosts";

export type SnippetId = string;

export const snippetKeys = [
  "enter", "tab", "escape", "backspace", "space", "up", "down", "left", "right", "ctrlC", "ctrlD", "ctrlZ", "ctrlL",
] as const;
export type SnippetKey = (typeof snippetKeys)[number];
/** What an Ask step takes: nothing (continue or stop), a text, or a secret typed without echo. */
export type AskAnswer = "none" | "text" | "secret";

/** One step of a multi-step Snippet (`SnippetStep` in the core; the JSON shape is shared with export and Backup). */
export type SnippetStep =
  | { type: "text"; text: string; enter: boolean }
  | { type: "key"; key: SnippetKey }
  | { type: "waitOutput"; text: string; timeoutSeconds: number }
  | { type: "waitCommand"; timeoutSeconds: number }
  | { type: "ask"; question: string; answer: AskAnswer };

/** The longest a step waits. */
export const MAX_STEP_TIMEOUT_SECONDS = 3600;

export interface SnippetDraft {
  name: string;
  /** A plain Snippet's text; unused (empty) when it has `steps`. */
  command: string;
  group: string | null;
  hostIds: HostId[];
  sendEnter: boolean;
  /**
   * A multi-step Snippet's steps, run in one Terminal; missing or empty for a plain command
   * (one text step is saved as one).
   */
  steps?: SnippetStep[];
}

export interface Snippet extends SnippetDraft {
  id: SnippetId;
}

export interface SnippetImportReport {
  added: Snippet[];
  skipped: string[];
}

export function listSnippets(): Promise<Snippet[]> {
  return invoke("snippets_list");
}

/** The saved list, then the whole list again after every change from any Window or a sync. */
export function watchSnippets(onChange: (snippets: Snippet[]) => void): Promise<Snippet[]> {
  const channel = new Channel<Snippet[]>();
  channel.onmessage = onChange;
  return invoke("snippets_watch", { onChange: channel });
}

export function saveSnippet(draft: SnippetDraft, id?: SnippetId): Promise<Snippet> {
  return invoke("snippet_save", { draft, id });
}

export function deleteSnippet(id: SnippetId): Promise<void> {
  return invoke("snippet_delete", { id });
}

export function exportSnippets(path: string): Promise<void> {
  return invoke("snippets_export", { path });
}

export function importSnippets(path: string): Promise<SnippetImportReport> {
  return invoke("snippets_import", { path });
}
