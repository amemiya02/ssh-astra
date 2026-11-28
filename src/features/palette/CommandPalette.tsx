import { AppWindow, Server, Zap } from "lucide-react";
import { useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@/components/ui/command";
import { ConnectionDot } from "@/features/connect/ConnectionDot";
import type { HostConnection } from "@/features/connect/hostConnection";
import { connectionSearch, quickConnectLabel } from "@/features/connect/quick-connect";
import { HostMonogram } from "@/features/hosts/HostMonogram";
import { recentHostIds, recentHostsSetting } from "@/features/hosts/host-history";
import { useHosts } from "@/features/hosts/hostsStore";
import { commandMarkDot, commandMarkState } from "@/features/terminal/command-decorations";
import type { CommandMark } from "@/features/terminal/command-marks";
import { useCommandOutlineSource, useOutlineCommands } from "@/features/terminal/command-outline";
import { useShellIntegration } from "@/features/terminal/shellIntegration";
import { hideAddresses, privacyModeSetting } from "@/features/workspace/privacy-mode";
import { currentPlatform } from "@/features/workspace/shortcuts";
import type { Host, HostId, QuickConnectTarget } from "@/lib/ipc/hosts";
import { useSetting } from "@/lib/storage";
import { cn } from "@/lib/utils";
import { useRegisteredActions } from "./palette-actions";
import { paletteScope, rankPalette, type PaletteEntry, type RankedEntry } from "./palette-search";

export interface PaletteTab {
  id: string;
  title: string;
}

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  /** The open tabs, in strip order, with the titles the strip shows. */
  tabs: PaletteTab[];
  /** The Terminal pane to switch to for each Host already open in this Window (`openHostPanes`). */
  openHosts: ReadonlyMap<HostId, string>;
  /** Every Host's Connection (`hostConnections`), shown on its row. */
  connections: ReadonlyMap<HostId, HostConnection>;
  /** The focused Terminal pane, whose Command marks `@` lists. */
  commandsPaneId?: string;
  onOpenHost(host: Host): void;
  onQuickConnect(target: QuickConnectTarget): void;
  onActivateTab(id: string): void;
  /** Shows a pane, activating its tab (so a Terminal waiting to be shown connects). */
  onFocusPane(paneId: string): void;
}

interface Row extends PaletteEntry {
  /** A Host row shows the Host's tile instead of the group's icon. */
  host?: Host;
  /** A command row shows the mark's state dot. */
  mark?: CommandMark;
  /** Shown after the title, also in privacy mode (unlike `detail`). */
  note?: string;
  shortcut?: string;
  /** `newTab`: the platform's modifier was held (a Host opens another Terminal). */
  run(newTab: boolean): void;
}

type Section = "recent" | PaletteEntry["group"] | "results";

const icons = { hosts: Server, tabs: AppWindow, actions: Zap, commands: Zap };

const platform = currentPlatform();
const newTabModifier = (event: { metaKey: boolean; ctrlKey: boolean }) => platform === "mac" ? event.metaKey : event.ctrlKey;

/**
 * The ⌘K palette: find and open a Host (or switch to its open Terminal), switch to a tab, run an
 * action from the registry (`usePaletteActions`), or after `@` jump to one of the focused
 * Terminal's commands. Ranking is `rankPalette`; cmdk only handles the keyboard and list.
 */
export function CommandPalette({ open, onOpenChange, ...props }: CommandPaletteProps) {
  const { t } = useTranslation();
  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t("palette.title")}
      description={t("palette.description")}
      showCloseButton={false}
      className="sm:max-w-xl"
      shouldFilter={false}
    >
      {/* Mounted only while open, so the palette follows nothing in the background. */}
      <PaletteContent {...props} close={() => onOpenChange(false)} />
    </CommandDialog>
  );
}

function PaletteContent({
  tabs, openHosts, connections, commandsPaneId, onOpenHost, onQuickConnect, onActivateTab, onFocusPane, close,
}: Omit<CommandPaletteProps, "open" | "onOpenChange"> & { close(): void }) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const hosts = useHosts((s) => s.tree.hosts);
  const [privacyMode] = useSetting(privacyModeSetting);
  const [recent] = useSetting(recentHostsSetting);
  const actions = useRegisteredActions();
  const source = useCommandOutlineSource(commandsPaneId ?? "");
  const commands = useOutlineCommands(source);
  const { status: shellStatus } = useShellIntegration(commandsPaneId ?? "");
  const newTab = useRef(false);
  const { scope, text } = paletteScope(query);

  const rows = useMemo((): Row[] => {
    const recency = new Map(recentHostIds(recent).map((id, i) => [id, i]));
    const addresses = hosts.map((host) => host.address);
    const shown = (line: string) => privacyMode ? hideAddresses(line, addresses, t("connect.details.hiddenAddress")) : line;
    return [
      ...hosts.map((host): Row => {
        const paneId = openHosts.get(host.id);
        return {
          id: `host:${host.id}`,
          group: "hosts",
          title: host.name,
          detail: `${host.user}@${host.address}${host.port === 22 ? "" : `:${host.port}`}`,
          tags: host.tags,
          recent: recency.get(host.id),
          ...(paneId !== undefined && { open: true as const }),
          host,
          run: (another) => paneId !== undefined && !another ? onFocusPane(paneId) : onOpenHost(host),
        };
      }),
      ...tabs.map((tab): Row => ({ id: `tab:${tab.id}`, group: "tabs", title: tab.title, run: () => onActivateTab(tab.id) })),
      ...actions.map(
        (action): Row => ({
          id: `action:${action.id}`,
          group: "actions",
          title: action.title,
          keywords: action.keywords,
          shortcut: action.shortcut,
          run: action.run,
        }),
      ),
      // Newest first. A folded command is shown at its prompt, its output left folded.
      ...commands.map((mark, index): Row => ({
        id: `command:${index}`,
        group: "commands",
        title: mark.commandLine === null ? t("terminal.commandOutline.unknownCommand") : shown(mark.commandLine),
        mark,
        note: source?.marks.folded(mark) ? t("palette.commandFolded") : undefined,
        run: () => void source?.reveal(mark),
      })).reverse(),
    ];
  }, [hosts, recent, tabs, actions, commands, source, openHosts, privacyMode, t, onOpenHost, onFocusPane, onActivateTab]);

  const sections = useMemo(() => {
    const ranked = rankPalette(rows, query);
    if (scope === "all") {
      const { exact, quick } = connectionSearch(hosts, query);
      const exactIndex = exact ? ranked.findIndex(({ entry }) => entry.host?.id === exact.id) : -1;
      if (exactIndex > 0) ranked.unshift(ranked.splice(exactIndex, 1)[0]!);
      if (quick) {
        const entry: Row = {
          id: "action:quickConnect",
          group: "actions",
          title: privacyMode ? t("quickConnect.action") : t("quickConnect.connectTo", { target: quickConnectLabel(quick) }),
          run: () => onQuickConnect(quick),
        };
        ranked.unshift({ entry, id: entry.id, titleMatches: [] });
      }
    }
    const out: { section: Section; items: RankedEntry<Row>[] }[] = [];
    for (const item of ranked) {
      const section: Section = text
        ? "results"
        : item.entry.recent !== undefined && scope === "all"
          ? "recent"
          : item.entry.group;
      const last = out.at(-1);
      if (last?.section === section) last.items.push(item);
      else out.push({ section, items: [item] });
    }
    return out;
  }, [rows, query, scope, text, hosts, onQuickConnect, privacyMode, t]);

  /** What `@` shows instead of a list when the focused Terminal has no Command marks. */
  let commandsMessage: string | undefined;
  if (scope === "commands" && commands.length === 0) {
    if (!source) commandsMessage = t("palette.commandsNeedTerminal");
    else commandsMessage = shellStatus === "available" || shellStatus === "starting"
      ? t("terminal.commandOutline.empty")
      : t("terminal.commandOutline.needsShellIntegration");
  }

  const run = (row: Row) => {
    close();
    row.run(newTab.current);
    newTab.current = false;
  };
  const noteModifier = (event: KeyboardEvent | MouseEvent) => {
    if (event.type === "click" || (event as KeyboardEvent).key === "Enter") newTab.current = newTabModifier(event);
  };
  const modifierLabel = platform === "mac" ? "⌘" : "Ctrl";

  return (
    <>
      <CommandInput value={query} onValueChange={setQuery} onKeyDown={noteModifier} placeholder={t("palette.placeholder")} />
      <CommandList className="max-h-96">
        {commandsMessage
          ? <p role="status" className="text-muted-foreground px-4 py-6 text-center text-sm">{commandsMessage}</p>
          : <CommandEmpty className="text-muted-foreground py-6 text-center text-sm">{t("palette.empty")}</CommandEmpty>}
        {sections.map(({ section, items }) => (
          <CommandGroup key={section} heading={section === "results" ? undefined : t(`palette.groups.${section}`)}>
            {items.map(({ entry, titleMatches }) => {
              const Icon = icons[entry.group];
              const connection = entry.host && connections.get(entry.host.id);
              return (
                <CommandItem key={entry.id} value={entry.id} onSelect={() => run(entry)} onClickCapture={noteModifier} className="py-2">
                  {entry.host
                    ? <HostMonogram host={entry.host} />
                    : entry.mark
                      ? <span aria-hidden className="flex size-5 shrink-0 items-center justify-center">
                          <span className={cn("size-2 rounded-full", commandMarkDot[commandMarkState(entry.mark)])} />
                        </span>
                      : <Icon aria-hidden />}
                  <span className={cn("min-w-0 flex-1 truncate", entry.mark && "font-mono text-xs", entry.mark?.commandLine === null && "text-muted-foreground italic")}
                    dir={entry.mark ? "ltr" : undefined}>
                    <Highlighted text={entry.title} indexes={titleMatches} />
                    {!privacyMode && entry.detail && <span className="text-muted-foreground ml-2 font-mono text-xs">{entry.detail}</span>}
                    {entry.note && <span className="text-muted-foreground ml-2 font-sans text-xs not-italic">{entry.note}</span>}
                  </span>
                  {connection && (
                    <>
                      <ConnectionDot state={connection} />
                      <span className="sr-only">{t(`tabs.status.${connection}`)}</span>
                    </>
                  )}
                  {entry.open && (
                    <span title={t("palette.openHint", { key: modifierLabel })}
                      className="text-muted-foreground border-border shrink-0 rounded border px-1.5 text-xs leading-5">
                      {t("palette.open")}
                    </span>
                  )}
                  {entry.shortcut && <CommandShortcut>{entry.shortcut}</CommandShortcut>}
                </CommandItem>
              );
            })}
          </CommandGroup>
        ))}
      </CommandList>
      <p className="text-muted-foreground border-t px-3 py-2 text-xs">{t("palette.hint", { key: modifierLabel })}</p>
    </>
  );
}

function Highlighted({ text, indexes }: { text: string; indexes: number[] }) {
  if (indexes.length === 0) return <>{text}</>;
  const hit = new Set(indexes);
  return (
    <>
      {Array.from({ length: text.length }, (_, i) => text.charAt(i)).map((char, i) =>
        hit.has(i) ? (
          <mark key={i} className="text-foreground bg-transparent font-semibold">
            {char}
          </mark>
        ) : (
          char
        ),
      )}
    </>
  );
}
