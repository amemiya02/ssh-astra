import { ArrowLeft, ArrowRight, EyeOff, ListPlus, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { IconButton } from "@/components/IconButton";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu";
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { Broadcast } from "@/features/workspace/broadcast";
import type { HostId } from "@/lib/ipc/hosts";
import type { Snippet } from "@/lib/ipc/snippets";
import { barSnippets, moveInBar, toggleInBar } from "./snippet-bar";
import { useSnippetLibrary, visibleOnHost } from "./snippet-library";
import { updateSnippetBar, useSnippetBar } from "./use-snippet-bar";

/**
 * A row of the Window's chosen Snippets below a Terminal, those for its Host only. A click
 * hands the Snippet to `onRun`, the Terminal's own Snippet runner (variables, confirmation).
 */
export function SnippetBar({ broadcast, paneId, hostId, onRun }: {
  broadcast: Broadcast;
  paneId: string;
  hostId?: HostId;
  onRun(snippet: Snippet): void;
}) {
  const { t } = useTranslation();
  const { bar, setShown } = useSnippetBar();
  const [library] = useSnippetLibrary();
  const canRun = useStore(broadcast.store, ({ writers }) => writers.has(paneId));
  const ready = library.status === "ready";
  const buttons = ready ? barSnippets(library.snippets, bar.snippetIds, hostId) : [];
  const shownIds = buttons.map(({ id }) => id);
  const offered = ready ? library.snippets.filter((snippet) => visibleOnHost(snippet, hostId)) : [];
  const move = (id: string, direction: -1 | 1) =>
    updateSnippetBar((saved) => ({ ...saved, snippetIds: moveInBar(saved.snippetIds, shownIds, id, direction) }));
  const toggle = (id: string) => updateSnippetBar((saved) => ({ ...saved, snippetIds: toggleInBar(saved.snippetIds, id) }));

  return (
    <div role="toolbar" aria-label={t("snippets.bar.label")}
      className="bg-surface border-border flex h-8.5 shrink-0 items-center gap-1 border-t pr-1 pl-2">
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none]">
        {library.status === "loading" && <span className="text-muted-foreground truncate text-xs">{t("snippets.loading")}</span>}
        {library.status === "error" && (
          <span role="alert" className="text-destructive truncate text-xs">{t("snippets.loadFailed", { message: library.message })}</span>
        )}
        {ready && buttons.length === 0 && <span className="text-muted-foreground truncate text-xs">{t("snippets.bar.empty")}</span>}
        {buttons.map((snippet, index) => (
          <ContextMenu key={snippet.id}>
            <ContextMenuTrigger asChild>
              <button
                type="button"
                data-snippet={snippet.id}
                title={snippet.name}
                disabled={!canRun}
                // Keep focus in the Terminal; the runner hands it back after a dialog.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onRun(snippet)}
                className="focus-visible:ring-ring/50 bg-muted text-foreground hover:bg-accent h-6 max-w-44 shrink-0 truncate rounded-sm border px-2 text-xs font-medium outline-none focus-visible:ring-[3px] focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50"
              >
                {snippet.name}
              </button>
            </ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem disabled={index === 0} onSelect={() => move(snippet.id, -1)}>
                <ArrowLeft />{t("snippets.bar.moveLeft")}
              </ContextMenuItem>
              <ContextMenuItem disabled={index === buttons.length - 1} onSelect={() => move(snippet.id, 1)}>
                <ArrowRight />{t("snippets.bar.moveRight")}
              </ContextMenuItem>
              <ContextMenuItem onSelect={() => toggle(snippet.id)}>
                <X />{t("snippets.bar.remove")}
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        ))}
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton label={t("snippets.bar.choose")} tooltipSide="top" onMouseDown={(event) => event.preventDefault()}>
            <ListPlus />
          </IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="end" className="max-h-(--radix-dropdown-menu-content-available-height) max-w-80 overflow-y-auto">
          {library.status === "loading" && <DropdownMenuItem disabled>{t("snippets.loading")}</DropdownMenuItem>}
          {ready && offered.length === 0 && <DropdownMenuItem disabled>{t("snippets.emptyHere")}</DropdownMenuItem>}
          {offered.map((snippet) => (
            <DropdownMenuCheckboxItem key={snippet.id} checked={bar.snippetIds.includes(snippet.id)}
              // Stay open to choose several.
              onSelect={(event) => event.preventDefault()}
              onCheckedChange={() => toggle(snippet.id)}>
              <span className="truncate" title={snippet.name}>{snippet.name}</span>
            </DropdownMenuCheckboxItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setShown(false)}>
            <EyeOff />{t("snippets.bar.hide")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
