import type { TerminalLinkOpen } from "./terminal-prefs";

/** What a click on a Terminal link does: its main action, its alternate one, or nothing. */
export type LinkClick = "main" | "alternate" | undefined;

/**
 * The action for a click under the `linkOpen` setting. Only the primary button
 * opens a link (a right-click opens the menu). With `click`, the modifier (Cmd
 * on macOS, Ctrl elsewhere) picks the alternate action; with `modifierClick`,
 * a click needs the modifier, and the modifier plus Shift picks the alternate.
 * A link with one action (a URL) runs it for either.
 */
export function linkClick(
  event: Pick<MouseEvent, "button" | "metaKey" | "ctrlKey" | "shiftKey">,
  mode: TerminalLinkOpen,
  mac: boolean,
): LinkClick {
  if (event.button !== 0) return;
  const modified = mac ? event.metaKey : event.ctrlKey;
  if (mode === "click") return modified ? "alternate" : "main";
  if (!modified) return;
  return event.shiftKey ? "alternate" : "main";
}

/** The modifier as the tooltips and Settings name it, with Shift added for a path's alternate action. */
export function linkModifier(mac: boolean, shift = false): string {
  if (mac) return shift ? "⌘⇧" : "⌘";
  return shift ? "Ctrl+Shift" : "Ctrl";
}

/**
 * A link under the pointer, for the Terminal menu: the address to copy and its
 * main action, or an IP address, which the menu offers to ping or Quick connect to.
 */
export type HoveredLink =
  | { kind?: "link"; address: string; open(): void }
  | { kind: "ip"; address: string; connectable: boolean };

/** Where a link provider reports the link under the pointer (`undefined` when it leaves). */
export interface TerminalLinks {
  hover(link: HoveredLink | undefined): void;
}
