import { ArrowRightLeft, Braces, FolderTree, House, Settings, SquareTerminal, Waypoints } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import { useResolvedShortcuts } from "@/features/workspace/shortcut-settings";
import { shortcutLabel } from "@/features/workspace/shortcuts";
import type { PaneKind } from "@/features/workspace/tabs";
import { cn } from "@/lib/utils";
import type { SidebarView } from "./shell-layout";

export interface NavRailProps {
  /** The sidebar view the column shows, and whether the column is open. */
  sidebarView: SidebarView;
  sidebarOpen: boolean;
  /** Clicking the active view collapses the column; any other opens it on that view. */
  onSidebarView(view: SidebarView): void;
  /** The kind of the focused tab's pane, to mark its rail item. */
  activeKind: PaneKind["kind"] | null;
  onHome(): void;
  onSftp(): void;
  onLocalTerminal(): void;
  onSettings(): void;
  /** Marks the Settings icon with a dot when an app update is waiting. */
  hasUpdate?: boolean;
}

/** The 48px activity rail: places to go (Home, the sidebar's views, SFTP) on top, Local terminal and Settings below. */
export function NavRail({
  sidebarView,
  sidebarOpen,
  onSidebarView,
  activeKind,
  onHome,
  onSftp,
  onLocalTerminal,
  onSettings,
  hasUpdate,
}: NavRailProps) {
  const { t } = useTranslation();
  const shortcuts = useResolvedShortcuts();
  return (
    <nav aria-label={t("shell.navigation")} className="bg-sidebar flex w-12 shrink-0 flex-col items-center pb-2">
      {/* Clear of the macOS traffic lights; also the window's drag handle. */}
      <div data-tauri-drag-region className="h-8.5 w-full shrink-0" />
      <AppMark />
      <div className="mt-2 flex w-full flex-col items-center gap-1 [@media(max-height:340px)]:mt-1 [@media(max-height:340px)]:gap-0.5">
        <RailButton label={t("rail.home")} active={activeKind === "home"} onClick={onHome}>
          <House />
        </RailButton>
        <RailButton
          label={t("rail.hosts")}
          pressed={sidebarOpen && sidebarView === "hosts"}
          onClick={() => onSidebarView("hosts")}
        >
          <FolderTree />
        </RailButton>
        <RailButton
          label={t("rail.forwards")}
          pressed={sidebarOpen && sidebarView === "forwards"}
          onClick={() => onSidebarView("forwards")}
        >
          <Waypoints />
        </RailButton>
        <RailButton
          label={t("snippets.title")}
          pressed={sidebarOpen && sidebarView === "snippets"}
          onClick={() => onSidebarView("snippets")}
        >
          <Braces />
        </RailButton>
        <RailButton label={t("sftp.open")} active={activeKind === "sftp"} onClick={onSftp}>
          <ArrowRightLeft />
        </RailButton>
      </div>
      <div className="mt-auto flex w-full flex-col items-center gap-1">
        <RailButton
          label={t("tabs.newLocalTerminal")}
          shortcut={shortcutLabel("newTab", shortcuts)}
          active={activeKind === "local-terminal"}
          onClick={onLocalTerminal}
        >
          <SquareTerminal />
        </RailButton>
        <RailButton
          label={t("settings.open")}
          shortcut={shortcutLabel("settings", shortcuts)}
          active={activeKind === "settings"}
          badge={hasUpdate}
          onClick={onSettings}
        >
          <Settings />
        </RailButton>
      </div>
    </nav>
  );
}

/**
 * One rail item, in one of two ways. A destination (`active`) takes you to a tab and gets the
 * selected tile while that tab is focused. A sidebar view is a toggle (`pressed`): while it is shown
 * its icon turns to the foreground colour and a 2px primary bar marks the rail's left edge, never
 * the tile, so the focused tab and the shown column never read as one state.
 */
function RailButton({
  label,
  shortcut,
  active,
  pressed,
  badge,
  onClick,
  children,
}: {
  label: string;
  shortcut?: string;
  active?: boolean;
  pressed?: boolean;
  badge?: boolean;
  onClick(): void;
  children: ReactNode;
}) {
  return (
    <div className="relative flex w-full justify-center">
      {pressed && (
        <span
          aria-hidden
          data-rail-indicator
          className="bg-primary absolute top-2 bottom-2 left-0 w-0.5 rounded-r-full shadow-[0_0_8px_color-mix(in_oklab,var(--primary)_55%,transparent)]"
        />
      )}
      <IconButton
        label={label}
        shortcut={shortcut}
        tooltipSide="right"
        aria-pressed={pressed}
        aria-current={active ? "page" : undefined}
        className={cn(
          "size-9 rounded-lg active:scale-[0.94] [&_svg:not([class*='size-'])]:size-[18px]",
          active
            ? "bg-selected text-primary ring-primary/20 hover:bg-selected hover:text-primary ring-1 ring-inset"
            : cn("hover:bg-accent active:bg-accent/70", pressed && "text-foreground hover:text-foreground"),
        )}
        onClick={onClick}
      >
        {children}
      </IconButton>
      {badge && (
        <span
          aria-hidden
          data-update-dot
          className="bg-primary ring-sidebar pointer-events-none absolute top-1.5 right-2.5 size-2 rounded-full ring-2"
        />
      )}
    </div>
  );
}

/** The app mark: a sideways `A` doubling as `>` with an underscore cursor inside a machined squircle. */
function AppMark() {
  return (
    <div
      aria-hidden
      className="bg-surface/75 surface-specular flex size-7 shrink-0 items-center justify-center rounded-[8px] border border-[var(--border-subtle)]"
    >
      <svg viewBox="0 0 24 24" className="text-foreground size-5 shrink-0" fill="none">
        <line x1="7.2" y1="8.3" x2="7.2" y2="15.7" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" opacity="0.65" />
        <path d="M4 6.2 12.2 12 4 17.8" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M13.5 17.8h6.7" stroke="currentColor" className="text-primary" strokeWidth="4.2" strokeLinecap="round" opacity="0.22" />
        <path d="M13.5 17.8h6.7" stroke="currentColor" className="text-primary" strokeWidth="2.3" strokeLinecap="round" />
      </svg>
    </div>
  );
}
