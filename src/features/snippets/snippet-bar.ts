import type { HostId } from "@/lib/ipc/hosts";
import type { Snippet, SnippetId } from "@/lib/ipc/snippets";
import { visibleOnHost } from "./snippet-library";

/** The Snippet bar below every Terminal of a Window: whether it shows, and its Snippets in order (the `layout` section). */
export interface SnippetBarLayout {
  shown: boolean;
  snippetIds: SnippetId[];
}

export const defaultSnippetBar: SnippetBarLayout = { shown: false, snippetIds: [] };

export function parseSnippetBar(raw: unknown): SnippetBarLayout {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return defaultSnippetBar;
  const { shown, snippetIds } = raw as Record<string, unknown>;
  const ids = Array.isArray(snippetIds)
    ? [...new Set(snippetIds.filter((id): id is string => typeof id === "string" && id !== ""))]
    : [];
  return { shown: shown === true, snippetIds: ids };
}

/** The bar's buttons for a Terminal on `hostId` (none for a Local terminal): saved order, deleted Snippets left out. */
export function barSnippets(library: readonly Snippet[], ids: readonly SnippetId[], hostId: HostId | undefined): Snippet[] {
  const byId = new Map(library.map((snippet) => [snippet.id, snippet]));
  return ids.flatMap((id) => {
    const snippet = byId.get(id);
    return snippet && visibleOnHost(snippet, hostId) ? [snippet] : [];
  });
}

/** Adds a Snippet at the end of the bar, or takes it out. */
export function toggleInBar(ids: readonly SnippetId[], id: SnippetId): SnippetId[] {
  return ids.includes(id) ? ids.filter((other) => other !== id) : [...ids, id];
}

/**
 * Swaps `id` with the button beside it on this bar (`shown`, in order), so buttons
 * hidden for this Host keep their places.
 */
export function moveInBar(ids: readonly SnippetId[], shown: readonly SnippetId[], id: SnippetId, direction: -1 | 1): SnippetId[] {
  const neighbour = shown[shown.indexOf(id) + direction];
  if (!shown.includes(id) || neighbour === undefined) return [...ids];
  return ids.map((other) => other === id ? neighbour : other === neighbour ? id : other);
}
