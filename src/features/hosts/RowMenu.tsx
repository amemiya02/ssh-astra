import { MoreHorizontal } from "lucide-react";
import { useState, type ReactNode } from "react";
import { IconButton } from "@/components/IconButton";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/** One row action, shown both in the right-click menu and the "More actions" menu. */
export type MenuEntry =
  | {
      type: "item";
      label: string;
      icon?: ReactNode;
      destructive?: boolean;
      disabled?: boolean;
      /** Nesting level, for "Move to" Group lists. */
      depth?: number;
      onSelect(): void;
    }
  | { type: "sub"; label: string; icon?: ReactNode; entries: MenuEntry[] }
  | { type: "separator" };

export type LazyMenuEntries = MenuEntry[] | (() => MenuEntry[]);

interface MenuComponents {
  Separator: typeof ContextMenuSeparator | typeof DropdownMenuSeparator;
  Sub: typeof ContextMenuSub | typeof DropdownMenuSub;
  SubTrigger: typeof ContextMenuSubTrigger | typeof DropdownMenuSubTrigger;
  SubContent: typeof ContextMenuSubContent | typeof DropdownMenuSubContent;
  Item: typeof ContextMenuItem | typeof DropdownMenuItem;
}

const contextComponents: MenuComponents = {
  Separator: ContextMenuSeparator,
  Sub: ContextMenuSub,
  SubTrigger: ContextMenuSubTrigger,
  SubContent: ContextMenuSubContent,
  Item: ContextMenuItem,
};

const dropdownComponents: MenuComponents = {
  Separator: DropdownMenuSeparator,
  Sub: DropdownMenuSub,
  SubTrigger: DropdownMenuSubTrigger,
  SubContent: DropdownMenuSubContent,
  Item: DropdownMenuItem,
};

function renderEntries(entries: MenuEntry[], ui: MenuComponents): ReactNode {
  return entries.map((entry, i) => {
    if (entry.type === "separator") return <ui.Separator key={i} />;
    if (entry.type === "sub") {
      return (
        <ui.Sub key={i}>
          <ui.SubTrigger className="gap-2">
            {entry.icon}
            {entry.label}
          </ui.SubTrigger>
          <ui.SubContent className="max-h-80 overflow-y-auto">{renderEntries(entry.entries, ui)}</ui.SubContent>
        </ui.Sub>
      );
    }
    return (
      <ui.Item
        key={i}
        variant={entry.destructive ? "destructive" : "default"}
        disabled={entry.disabled}
        style={entry.depth ? { paddingLeft: 8 + entry.depth * 12 } : undefined}
        onSelect={entry.onSelect}
      >
        {entry.icon}
        {entry.label}
      </ui.Item>
    );
  });
}

function resolveEntries(entries: LazyMenuEntries): MenuEntry[] {
  return typeof entries === "function" ? entries() : entries;
}

/** Wraps a row so right-clicking it opens its actions. */
export function RowContextMenu({ entries, children }: { entries: LazyMenuEntries; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <ContextMenu onOpenChange={setOpen}>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="min-w-44">
        {open ? renderEntries(resolveEntries(entries), contextComponents) : null}
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** The row's hover "More actions" button, for pointer and keyboard users who don't right-click. */
export function RowMoreMenu({
  entries,
  label,
  className,
  align = "start",
}: {
  entries: LazyMenuEntries;
  label: string;
  className?: string;
  align?: "start" | "end";
}) {
  const [open, setOpen] = useState(false);
  return (
    <DropdownMenu onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <IconButton label={label} className={className}>
          <MoreHorizontal />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="min-w-44">
        {open ? renderEntries(resolveEntries(entries), dropdownComponents) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
