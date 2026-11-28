/**
 * How a closing pane leaves its Durable Terminal (ADR 0004). A pane that goes away detaches by
 * default, so its shell keeps running on the Host (a tab closed with Keep running, a pane that
 * closed after its Connection was lost, a Window closing). Only a tab closed with End ends it:
 * `App` marks those panes before the close, and the Terminal reads the mark as it closes.
 */
const ending = new Set<string>();

export const durableClose = {
  /** These panes' Durable Terminals end when they close. */
  end(paneIds: Iterable<string>): void {
    for (const id of paneIds) ending.add(id);
  },
  /** Whether the pane closes with End; forgets the mark. */
  take(paneId: string): boolean {
    return ending.delete(paneId);
  },
};
