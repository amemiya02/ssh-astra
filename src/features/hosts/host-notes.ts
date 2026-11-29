/**
 * A Host's notes as the Host list and Home show them. Notes are free text that may name
 * anything (addresses, people, where a password is kept), so privacy mode shows none.
 */
export function shownNotes(host: { notes?: string }, privacyMode: boolean): string | undefined {
  return privacyMode || !host.notes ? undefined : host.notes;
}
