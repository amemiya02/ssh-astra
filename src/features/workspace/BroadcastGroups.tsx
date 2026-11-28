import { Pause, Play, Plus, Radio } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Button } from "@/components/ui/button";
import {
  ContextMenuCheckboxItem,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuPortal,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { broadcastGroupOf, type Broadcast } from "./broadcast";
import { newBroadcastGroupRequests as newGroupRequests, requestNewBroadcastGroup } from "./broadcast-group-requests";
import { maxBroadcastGroupName } from "./workspace-layout";

/** Names a new group; the Terminal it was asked for joins it. */
export function NewBroadcastGroupDialog({ broadcast }: { broadcast: Broadcast }) {
  const { t } = useTranslation();
  const paneId = useStore(newGroupRequests, (state) => state.paneId);
  const count = useStore(broadcast.store, (state) => state.groups.length);
  const [draft, setDraft] = useState<{ paneId: string; name: string } | null>(null);
  // A new request starts from a fresh default name.
  if (paneId !== null && draft?.paneId !== paneId) setDraft({ paneId, name: t("broadcast.groups.defaultName", { n: count + 1 }) });
  if (paneId === null && draft !== null) setDraft(null);
  const close = () => newGroupRequests.setState({ paneId: null });
  const name = draft?.name.trim() ?? "";
  return (
    <Dialog open={paneId !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent showCloseButton={false} className="sm:max-w-100" onCloseAutoFocus={(event) => {
        event.preventDefault();
        if (draft) document.querySelector<HTMLElement>(`#pane-${CSS.escape(draft.paneId)} textarea`)?.focus();
      }}>
        <DialogHeader>
          <DialogTitle>{t("broadcast.groups.dialogTitle")}</DialogTitle>
          <DialogDescription>{t("broadcast.groups.dialogDescription")}</DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-4" onSubmit={(event) => {
          event.preventDefault();
          if (!draft || !name) return;
          broadcast.createGroup(name, draft.paneId);
          close();
        }}>
          <Input value={draft?.name ?? ""} maxLength={maxBroadcastGroupName} aria-label={t("broadcast.groups.name")}
            onChange={(event) => draft && setDraft({ ...draft, name: event.target.value })} />
          <DialogFooter>
            <DialogClose asChild><Button type="button" variant="outline">{t("broadcast.groups.cancel")}</Button></DialogClose>
            <Button type="submit" disabled={!name}>{t("broadcast.groups.create")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The Terminal menu's Broadcast submenu: the preset groups, the pane's named group, membership and pause. */
export function BroadcastMenu({ broadcast, paneId, tabId }: { broadcast: Broadcast; paneId: string; tabId: string }) {
  const { t } = useTranslation();
  const takesInput = useStore(broadcast.store, ({ writers }) => writers.has(paneId));
  const mode = useStore(broadcast.store, (state) => state.mode);
  const paused = useStore(broadcast.store, (state) => state.paused !== null);
  const groups = useStore(broadcast.store, (state) => state.groups);
  const group = broadcastGroupOf({ groups }, paneId);
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger disabled={!takesInput} className="gap-2 data-[disabled]:pointer-events-none data-[disabled]:opacity-50">
        <Radio />{t("broadcast.menu")}
      </ContextMenuSubTrigger>
      <ContextMenuPortal>
        <ContextMenuSubContent className="max-h-(--radix-context-menu-content-available-height) max-w-80 overflow-x-hidden overflow-y-auto">
          <ContextMenuCheckboxItem checked={mode?.scope === "tab" && mode.tabId === tabId}
            onCheckedChange={() => broadcast.toggle("tab", tabId)}>
            {t("broadcast.toTab")}
          </ContextMenuCheckboxItem>
          <ContextMenuCheckboxItem checked={mode?.scope === "window"} onCheckedChange={() => broadcast.toggle("window", tabId)}>
            {t("broadcast.toWindow")}
          </ContextMenuCheckboxItem>
          {group && (
            <ContextMenuCheckboxItem checked={mode?.scope === "group" && mode.groupId === group.id}
              onCheckedChange={() => broadcast.toggleGroup(group.id)}>
              <span className="truncate">{t("broadcast.menuToGroup", { name: group.name })}</span>
            </ContextMenuCheckboxItem>
          )}
          {mode && (
            <ContextMenuItem onSelect={paused ? broadcast.resume : broadcast.pause}>
              {paused ? <Play /> : <Pause />}{t(paused ? "broadcast.resume" : "broadcast.pause")}
            </ContextMenuItem>
          )}
          <ContextMenuSeparator />
          <ContextMenuLabel>{t("broadcast.groups.label")}</ContextMenuLabel>
          <ContextMenuRadioGroup value={group?.id ?? ""} onValueChange={(id) => broadcast.joinGroup(paneId, id || null)}>
            <ContextMenuRadioItem value="">{t("broadcast.groups.none")}</ContextMenuRadioItem>
            {groups.map((option) => (
              <ContextMenuRadioItem key={option.id} value={option.id}>
                <span className="truncate">{option.name}</span>
              </ContextMenuRadioItem>
            ))}
          </ContextMenuRadioGroup>
          <ContextMenuItem onSelect={() => requestNewBroadcastGroup(paneId)}>
            <Plus />{t("broadcast.groups.new")}
          </ContextMenuItem>
        </ContextMenuSubContent>
      </ContextMenuPortal>
    </ContextMenuSub>
  );
}
