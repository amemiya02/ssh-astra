import { X } from "lucide-react";
import { Tabs } from "radix-ui";
import { useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import { usePaletteActions, type PaletteAction } from "@/features/palette/palette-actions";
import { FilePanelDockContext, useFilePanelDock } from "@/features/shell/file-panel-dock";
import { CommandOutline } from "@/features/terminal/CommandOutline";
import type { TerminalDockView } from "@/features/workspace/tabs";
import type { TerminalId } from "@/lib/ipc/terminal";
import { ResourcePanel } from "./ResourcePanel";
import type { ResourceHistories } from "./resource-history";

const tabStyle = "h-full border-b-2 border-transparent px-2 pt-0.5 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[state=active]:border-primary data-[state=active]:text-foreground";

const pageVisible = () => document.visibilityState === "visible";
function subscribePageVisibility(changed: () => void) {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
}

export type { TerminalDockView };

const hideLabels = {
  files: "files.hide",
  resources: "resources.hide",
  outline: "terminal.commandOutline.hide",
} as const satisfies Record<TerminalDockView, string>;

/** The views available in a remote Terminal's dock: File panel, Resource panel and Command outline. */
export function TerminalDock({ paneId, terminalId, generation = 0, histories, view, paused, onSelect, children }: {
  paneId: string;
  generation?: number;
  histories: ResourceHistories;
  terminalId: TerminalId | null;
  view: TerminalDockView;
  paused: boolean;
  onSelect(view: TerminalDockView): void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const dock = useFilePanelDock();
  const { collapse, collapsed, expand } = dock;
  const visible = useSyncExternalStore(subscribePageVisibility, pageVisible);
  const resources = view === "resources";
  // The palette runs the latest callbacks without re-registering on every render.
  const showOutline = useRef(() => {});
  useEffect(() => {
    showOutline.current = () => {
      onSelect("outline");
      expand();
    };
  });
  usePaletteActions(useMemo((): PaletteAction[] => [{
    id: "terminal.commandOutline",
    title: t("terminal.commandOutline.show"),
    keywords: [t("terminal.commandOutline.tab")],
    run: () => showOutline.current(),
  }], [t]));
  return (
    <Tabs.Root activationMode="manual" value={view} onValueChange={(next) => onSelect(next as TerminalDockView)}
      className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-10 shrink-0 items-center justify-between gap-1 border-b px-2">
        <Tabs.List aria-label={t("resources.dock")} className="flex h-full items-center gap-1">
          <Tabs.Trigger value="files" className={tabStyle}>{t("files.title")}</Tabs.Trigger>
          <Tabs.Trigger value="resources" className={tabStyle}>{t("resources.title")}</Tabs.Trigger>
          <Tabs.Trigger value="outline" className={tabStyle}>{t("terminal.commandOutline.tab")}</Tabs.Trigger>
        </Tabs.List>
        <IconButton label={t(hideLabels[view])} onClick={collapse}><X /></IconButton>
      </header>
      <Tabs.Content forceMount value="files" className="min-h-0 flex-1 flex-col outline-none data-[state=active]:flex" hidden={view !== "files"}>
        <FilePanelDockContext value={{ ...dock, collapsed: collapsed || view !== "files" }}>{children}</FilePanelDockContext>
      </Tabs.Content>
      <Tabs.Content value="resources" className="min-h-0 flex-1 overflow-auto outline-none" hidden={!resources}>
        {resources && !collapsed && !paused && visible && (
          terminalId === null
            ? <p className="text-muted-foreground p-4 text-sm" role="status">{t("resources.connect")}</p>
            : <ResourcePanel key={`${terminalId}:${generation}`} terminalId={terminalId} generation={generation} histories={histories} />
        )}
      </Tabs.Content>
      <Tabs.Content value="outline" className="min-h-0 flex-1 flex-col outline-none data-[state=active]:flex" hidden={view !== "outline"}>
        {view === "outline" && !collapsed && !paused && (
          <CommandOutline paneId={paneId} previewSide={dock.dock === "right" ? "left" : "top"} />
        )}
      </Tabs.Content>
    </Tabs.Root>
  );
}
