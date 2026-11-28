import { tabPanes, type TabsState } from "@/features/workspace/tabs";
import type { HostId } from "@/lib/ipc/hosts";

/**
 * The pane the palette switches to for each Host with a Terminal open in this Window: in the
 * active tab, else the tab active most recently, else the first on the strip; within a tab, the
 * focused pane, else the one focused most recently. A Terminal yet to connect counts too.
 */
export function openHostPanes({ tabs, activeId, tabHistory = [] }: TabsState): ReadonlyMap<HostId, string> {
  const rank = (id: string) => {
    if (id === activeId) return -1;
    const at = tabHistory.indexOf(id);
    return at === -1 ? tabHistory.length : at;
  };
  const ordered = tabs.map((tab, index) => ({ tab, index })).sort((x, y) => rank(x.tab.id) - rank(y.tab.id) || x.index - y.index);
  const panes = new Map<HostId, string>();
  for (const { tab } of ordered) {
    const byId = new Map(tabPanes(tab).map((pane) => [pane.id, pane]));
    const order = new Set([tab.activePaneId, ...(tab.focusHistory ?? []), ...byId.keys()]);
    for (const id of order) {
      const pane = byId.get(id);
      if (pane?.kind === "remote-terminal" && !panes.has(pane.host.id)) panes.set(pane.host.id, pane.id);
    }
  }
  return panes;
}
