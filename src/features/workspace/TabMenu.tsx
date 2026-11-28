import { BookmarkPlus, Copy, Palette, Pencil, SquareArrowOutUpRight, X } from "lucide-react";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import {
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu";
import { TerminalOutputMenuItems } from "@/features/terminal/TerminalOutputMenuItems";
import { isTemporaryHost, type TemporaryHost } from "@/lib/ipc/hosts";
import { ansiHues } from "@/theme/monogram-ink";
import { canMoveToWindow, liveMoveTerminals } from "./tab-window-move";
import { activePane, canDuplicateTab, hasTerminal, tabPanes, type Tab, type TabMenuAction } from "./tabs";

export function TabMenu({ tab, vertical, onAction, onRename, onSaveTemporaryHost, onMoveToWindow }: {
  tab: Tab;
  vertical: boolean;
  onAction(action: TabMenuAction): void;
  /** Edit the title in place on the tab (`TabStrip`). */
  onRename(): void;
  onSaveTemporaryHost?(host: TemporaryHost): void;
  onMoveToWindow?(tab: Tab): void;
}) {
  const { t } = useTranslation();
  const moveAvailable = useStore(liveMoveTerminals, (live) => canMoveToWindow(tab, live));
  // Focus goes to the Host editor, not back to the tab.
  const keepFocus = useRef(false);
  // The title field takes focus once the menu has let it go.
  const renameOnClose = useRef(false);
  const [temporaryHost] = [activePane(tab), ...tabPanes(tab)].flatMap((pane) =>
    "host" in pane && isTemporaryHost(pane.host) ? [pane.host] : [],
  );
  return (
    <>
      <ContextMenuContent className="min-w-44" onCloseAutoFocus={(event) => {
        if (keepFocus.current || renameOnClose.current) event.preventDefault();
        if (renameOnClose.current) onRename();
        keepFocus.current = false;
        renameOnClose.current = false;
      }}>
        {/* tmux names a tmux window's tab, and closes it. */}
        <ContextMenuItem disabled={tab.tmux !== undefined} onSelect={() => {
          renameOnClose.current = true;
        }}>
          <Pencil />
          {t("tabs.rename")}
        </ContextMenuItem>
        <ContextMenuSub>
          <ContextMenuSubTrigger className="gap-2">
            <Palette />
            {t("tabs.color.label")}
          </ContextMenuSubTrigger>
          <ContextMenuSubContent>
            <ContextMenuRadioGroup value={tab.color ?? "automatic"} onValueChange={(value) => {
              onAction({ type: "setTabColor", id: tab.id, color: ansiHues.find((hue) => hue === value) });
            }}>
              <ContextMenuRadioItem value="automatic">{t("tabs.color.automatic")}</ContextMenuRadioItem>
              {ansiHues.map((hue) => (
                <ContextMenuRadioItem key={hue} value={hue}>
                  <span aria-hidden className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: `var(--ansi-${hue}-ink)` }} />
                  {t(`tabs.color.${hue}`)}
                </ContextMenuRadioItem>
              ))}
            </ContextMenuRadioGroup>
          </ContextMenuSubContent>
        </ContextMenuSub>
        <ContextMenuCheckboxItem checked={tab.locked ?? false} onCheckedChange={(locked) => {
          onAction({ type: "setTabLocked", id: tab.id, locked });
        }}>
          {t("tabs.lock")}
        </ContextMenuCheckboxItem>
        {hasTerminal(tab) && (
          <>
            <ContextMenuCheckboxItem checked={tab.notify?.finish ?? false} onCheckedChange={(on) => {
              onAction({ type: "setTabNotify", id: tab.id, event: "finish", on });
            }}>
              {t("tabs.notifyOnFinish")}
            </ContextMenuCheckboxItem>
            <ContextMenuCheckboxItem checked={tab.notify?.output ?? false} onCheckedChange={(on) => {
              onAction({ type: "setTabNotify", id: tab.id, event: "output", on });
            }}>
              {t("tabs.notifyOnOutput")}
            </ContextMenuCheckboxItem>
          </>
        )}
        <ContextMenuItem disabled={!canDuplicateTab(tab)} onSelect={() => onAction({
          type: "duplicateTab",
          id: tab.id,
          tabId: crypto.randomUUID(),
          paneIds: tabPanes(tab).map(() => crypto.randomUUID()),
        })}>
          <Copy />
          {t("tabs.duplicate")}
        </ContextMenuItem>
        {onMoveToWindow && (
          <ContextMenuItem disabled={!moveAvailable} onSelect={() => onMoveToWindow(tab)}>
            <SquareArrowOutUpRight />
            {t("tabs.moveToNewWindow")}
          </ContextMenuItem>
        )}
        {temporaryHost && onSaveTemporaryHost && (
          <ContextMenuItem onSelect={() => {
            keepFocus.current = true;
            onSaveTemporaryHost(temporaryHost);
          }}>
            <BookmarkPlus />
            {t("quickConnect.saveAsHost")}
          </ContextMenuItem>
        )}
        <TerminalOutputMenuItems paneId={tab.activePaneId} />
        <ContextMenuSeparator />
        <ContextMenuItem disabled={tab.locked || tab.tmux !== undefined} onSelect={() => onAction({ type: "close", id: tab.id })}>
          <X />
          {t("tabs.closeTab")}
        </ContextMenuItem>
        <ContextMenuItem inset onSelect={() => onAction({ type: "closeOthers", id: tab.id })}>
          {t("tabs.closeOthers")}
        </ContextMenuItem>
        <ContextMenuItem inset onSelect={() => onAction({ type: "closeRight", id: tab.id })}>
          {t(vertical ? "tabs.closeBelow" : "tabs.closeRight")}
        </ContextMenuItem>
      </ContextMenuContent>
    </>
  );
}
