import { tabPanes, type Tab } from "@/features/workspace/tabs";
import type { Host } from "@/lib/ipc/hosts";

/**
 * The saved Host or Snippet a launch request names: its id, else its exact name, else its name
 * in any case. Several with that name are `ambiguous`, never one picked at random.
 */
export function resolveReference<T extends { id: string; name: string }>(
  items: readonly T[], reference: string,
): T | "notFound" | "ambiguous" {
  // A Temporary Host is no saved Host: a launch can reach it only as an address.
  const saved = items.filter((item) => !("temporary" in item && item.temporary === true));
  const byId = saved.find((item) => item.id === reference);
  if (byId) return byId;
  const folded = reference.toLocaleLowerCase();
  for (const matches of [
    saved.filter((item) => item.name === reference),
    saved.filter((item) => item.name.toLocaleLowerCase() === folded),
  ]) {
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) return "ambiguous";
  }
  return "notFound";
}

/**
 * The remote Terminal in this window a launched Snippet types into: the focused one when no Host
 * is named, else the named Host's focused Terminal, its first connected one in tab order, or its
 * first one.
 */
export function snippetTarget(
  tabs: readonly Tab[], focusedPaneId: string | undefined, host: Host | undefined,
): { paneId: string; host: Host } | "noFocusedTerminal" | "hostNotOpen" {
  const remotes = tabs.flatMap(tabPanes).flatMap((pane) => pane.kind === "remote-terminal" ? [pane] : []);
  const focused = remotes.find((pane) => pane.id === focusedPaneId);
  if (!host) return focused ? { paneId: focused.id, host: focused.host } : "noFocusedTerminal";
  const own = remotes.filter((pane) => pane.host.id === host.id);
  const pane = own.find((pane) => pane.id === focusedPaneId) ??
    own.find((pane) => pane.status === "connected") ?? own[0];
  return pane ? { paneId: pane.id, host: pane.host } : "hostNotOpen";
}
