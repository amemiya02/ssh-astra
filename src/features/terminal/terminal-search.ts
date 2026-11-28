import type { TerminalPrefs } from "./terminal-prefs";

/** The find options kept in the `terminal` settings section. */
export type TerminalSearchOption = "searchCaseSensitive" | "searchWholeWord" | "searchRegex";
export type TerminalSearchOptions = Pick<TerminalPrefs, TerminalSearchOption>;

export const terminalSearchOptions: readonly TerminalSearchOption[] = ["searchCaseSensitive", "searchWholeWord", "searchRegex"];

/** The longest selection that fills the find bar when it opens. */
const maxSelectionQuery = 200;

/** Whether the search addon would throw on this query: a regular expression it cannot compile. */
export function invalidSearchQuery(query: string, { searchRegex }: TerminalSearchOptions): boolean {
  if (!searchRegex || !query) return false;
  try {
    // The flags the search addon compiles with.
    new RegExp(query, "g");
    return false;
  } catch {
    return true;
  }
}

/** The find query for a selection, escaped in regex mode; none for an empty, multi-line or overlong one. */
export function searchQueryFromSelection(selection: string, { searchRegex }: TerminalSearchOptions): string | undefined {
  if (!selection.trim() || /[\r\n]/.test(selection) || selection.length > maxSelectionQuery) return undefined;
  return searchRegex ? selection.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&") : selection;
}
