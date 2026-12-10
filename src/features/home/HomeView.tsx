import { FileInput, Plus, Search, Server, SquareTerminal } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SearchField } from "@/components/SearchField";
import { SegmentedControl } from "@/components/SegmentedControl";
import { Button } from "@/components/ui/button";
import { ConnectionDot } from "@/features/connect/ConnectionDot";
import type { HostConnection } from "@/features/connect/hostConnection";
import { usePastedSsh } from "@/features/connect/pasted-ssh";
import { connectionSearch } from "@/features/connect/quick-connect";
import { SshCommandNotes } from "@/features/connect/SshCommandNotes";
import type { SshCommandHost } from "@/features/connect/ssh-command";
import { HostMonogram } from "@/features/hosts/HostMonogram";
import { OpenSshMissing } from "@/features/hosts/openSshSync";
import { Highlighted } from "@/features/hosts/HostList";
import { HostSortMenu } from "@/features/hosts/HostSortMenu";
import { HostTagFilter } from "@/features/hosts/HostTagFilter";
import { recentHostIds, recentHostsSetting } from "@/features/hosts/host-history";
import { hostSortSetting, sortHostTree } from "@/features/hosts/host-sort";
import { hasHostTag } from "@/features/hosts/host-tags";
import { shownNotes } from "@/features/hosts/host-notes";
import { hostHue, hueClasses } from "@/features/hosts/hostHue";
import { hostMenuEntries } from "@/features/hosts/hostMenu";
import type { HostMatches } from "@/features/hosts/hostTree";
import { RowContextMenu, RowMoreMenu } from "@/features/hosts/RowMenu";
import { useHosts } from "@/features/hosts/hostsStore";
import type { HostsController } from "@/features/hosts/useHostsController";
import { privacyModeSetting, privateTarget, workspaceHostName } from "@/features/workspace/privacy-mode";
import { reportHomeFirstPaint } from "@/lib/ipc/home";
import type { Host, HostId, QuickConnectTarget } from "@/lib/ipc/hosts";
import { defineSection, useSetting } from "@/lib/storage";
import { cn } from "@/lib/utils";
import { firstHost, homeSections, recentHostsOf } from "./homeSections";

const recentLimit = 4;
const cardGrid = "grid gap-2.5 [grid-template-columns:repeat(auto-fill,minmax(15rem,1fr))]";

type HomeLayout = "cards" | "list";
const homeLayoutSetting = defineSection<HomeLayout>("homeLayout", "cards", (raw) => raw === "list" ? "list" : "cards");

interface HomeViewProps {
  /** The Home tab is the one shown: its search field takes focus. */
  active: boolean;
  controller: HostsController;
  /** Each Host's Connection (a Terminal, "Connect only" or a Port forward). */
  connections: ReadonlyMap<HostId, HostConnection>;
  onOpenLocalTerminal(): void;
  onQuickConnect(target: QuickConnectTarget): void;
}

/**
 * The Host vault: search, the actions for getting Hosts in, Hosts opened lately, and every Host
 * by Group. Host cards and rows open Terminals and share the Host list's actions.
 */
export function HomeView({ active, controller, connections, onOpenLocalTerminal, onQuickConnect }: HomeViewProps) {
  const { t } = useTranslation();
  const tree = useHosts((s) => s.tree);
  const status = useHosts((s) => s.status);
  const loadError = useHosts((s) => s.error);
  const [privacyMode] = useSetting(privacyModeSetting);
  const [recent] = useSetting(recentHostsSetting);
  const [sort, setSort] = useSetting(hostSortSetting);
  const [layout, setLayout] = useSetting(homeLayoutSetting);
  const listView = layout === "list";
  const hostLayout = listView ? "grid grid-cols-1 gap-1.5" : cardGrid;
  const [query, setQuery] = useState("");
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const measurement = window as Window & { __sshastraMeasureStartup?: boolean };
    if (!active || !measurement.__sshastraMeasureStartup) return;
    let afterPaint = 0;
    const beforePaint = requestAnimationFrame(() => {
      afterPaint = requestAnimationFrame(() => {
        delete measurement.__sshastraMeasureStartup;
        void reportHomeFirstPaint();
      });
    });
    return () => {
      cancelAnimationFrame(beforePaint);
      cancelAnimationFrame(afterPaint);
    };
  }, [active]);

  const empty = tree.hosts.length === 0;
  useEffect(() => {
    if (active) search.current?.focus({ preventScroll: true });
  }, [active]);

  const searching = query.trim() !== "";
  const filtering = searching || selectedTag !== null;
  const { exact: exactHost, quick: typed } = connectionSearch(tree.hosts, query);
  // A pasted `ssh` command or `ssh://` link: Quick connect when it holds only a destination.
  const pasted = usePastedSsh(query, tree.hosts);
  const fromCommand = pasted.kind === "command" ? pasted.host : undefined;
  const quick = pasted.kind === "link" ? pasted.target : fromCommand?.quick ? fromCommand.target : typed;
  const exact = selectedTag === null || hasHostTag(exactHost?.tags, selectedTag) ? exactHost : undefined;
  const sortHistory = sort === "recent" ? recent : undefined;
  const sortedTree = useMemo(() => sortHostTree(tree, sort, sortHistory), [tree, sort, sortHistory]);
  const sections = useMemo(() => homeSections(exact
    ? { ...sortedTree, hosts: sortedTree.hosts.filter((host) => host.id !== exact.id) }
    : sortedTree, query, selectedTag), [sortedTree, query, exact, selectedTag]);
  const recents = useMemo(() => recentHostsOf(tree.hosts, recentHostIds(recent), recentLimit), [tree.hosts, recent]);
  const { actions, messages } = controller;
  const runQuickConnect = (target: QuickConnectTarget) => {
    setQuery("");
    onQuickConnect(target);
  };
  const newHostFrom = (command: SshCommandHost) => {
    setQuery("");
    controller.newHostFrom(command);
  };

  return (
    <div className="bg-surface h-full overflow-y-auto">
      <div className="mx-auto flex max-w-6xl flex-col gap-6 px-6 py-6">
        <div className="flex flex-wrap items-center gap-2">
          <SearchField
            inputRef={search}
            size="md"
            className="min-w-56 flex-1"
            value={query}
            onChange={setQuery}
            label={t("home.search")}
            clearLabel={t("hosts.clearSearch")}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || !searching) return;
              const first = exact ?? firstHost(sections);
              if (quick) {
                event.preventDefault();
                runQuickConnect(quick);
              } else if (fromCommand) {
                event.preventDefault();
                newHostFrom(fromCommand);
              } else if (first) {
                event.preventDefault();
                actions.open(first);
              }
            }}
          />
          {!empty && <HostSortMenu order={sort} onChange={setSort} />}
          {!empty && (
            <SegmentedControl
              label={t("home.layout.label")}
              value={layout}
              options={[{ value: "cards", label: t("home.layout.cards") }, { value: "list", label: t("home.layout.list") }]}
              onChange={setLayout}
            />
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={controller.newHost}>
              <Plus aria-hidden />
              {t("hosts.new")}
            </Button>
            <Button variant="outline" onClick={onOpenLocalTerminal}>
              <SquareTerminal aria-hidden />
              {t("tabs.localTerminal")}
            </Button>
            <Button variant="outline" onClick={controller.openImport}>
              <FileInput aria-hidden />
              {t("hosts.import.action")}
            </Button>
          </div>
        </div>
        <HostTagFilter hosts={tree.hosts} value={selectedTag} onChange={setSelectedTag} />
        {messages}
        {quick && (
          <Button variant="outline" className="w-fit" onClick={() => runQuickConnect(quick)}>
            <SquareTerminal aria-hidden />
            {t("quickConnect.connectTo", { target: privateTarget(quick, privacyMode) })}
          </Button>
        )}
        {fromCommand && (
          <div className="grid gap-2">
            <Button variant={quick ? "ghost" : "outline"} className="w-fit" onClick={() => newHostFrom(fromCommand)}>
              <Plus aria-hidden />
              {t("sshCommand.newHost")}
            </Button>
            <SshCommandNotes host={fromCommand} />
          </div>
        )}
        {pasted.kind === "unreadable" && <p className="text-muted-foreground text-xs">{t("sshCommand.unreadable")}</p>}
        {exact && (
          <div className={hostLayout}>
            <HomeHost host={exact} listView={listView} privacyMode={privacyMode} controller={controller} connection={connections.get(exact.id)} />
          </div>
        )}
        {status === "error" ? (
          <p role="alert" className="text-destructive text-xs">
            {loadError}
          </p>
        ) : empty && !filtering ? (
          status === "ready" && (
            <div className="flex flex-col items-start gap-2.5 py-10">
              <div className="bg-muted surface-specular flex size-10 items-center justify-center rounded-xl border border-[var(--border-subtle)]">
                <Server className="text-muted-foreground size-5" aria-hidden />
              </div>
              <h2 className="text-base font-semibold">{t("home.emptyTitle")}</h2>
              <p className="text-muted-foreground max-w-prose text-pretty">{t("home.emptyBody")}</p>
            </div>
          )
        ) : sections.length === 0 && !quick && !exact && pasted.kind === "none" ? (
          <div className="flex flex-col items-start gap-2.5 py-10">
            <div className="bg-muted surface-specular flex size-10 items-center justify-center rounded-xl border border-[var(--border-subtle)]">
              <Search className="text-muted-foreground size-5" aria-hidden />
            </div>
            <h2 className="font-semibold">{t("hosts.noResultsTitle")}</h2>
            <p className="text-muted-foreground text-pretty">{t("hosts.noResultsBody")}</p>
          </div>
        ) : (
          <>
            {!filtering && recents.length > 0 && (
              <section aria-labelledby="home-recent" className="flex flex-col gap-2.5">
                <h2 id="home-recent" className="text-sm font-semibold">
                  {t("home.recent")}
                </h2>
                <ul className={hostLayout}>
                  {recents.map((host) => (
                    <li key={host.id}>
                      <HomeHost host={host} listView={listView} privacyMode={privacyMode} controller={controller} connection={connections.get(host.id)} />
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {sections.map((section) => (
              <section key={section.id} aria-labelledby={`home-group-${section.id}`} className="flex flex-col gap-2.5">
                <h2 id={`home-group-${section.id}`} className="flex items-center gap-2 text-sm font-semibold">
                  <span>{section.title ?? t(tree.groups.length > 0 ? "home.ungrouped" : "home.hosts")}</span>
                  <span className="bg-muted text-muted-foreground rounded-full border border-[var(--border-subtle)] px-1.5 py-0.5 text-[11px] leading-none font-medium tabular-nums">
                    {section.hosts.length}
                  </span>
                </h2>
                <ul className={hostLayout}>
                  {section.hosts.map(({ host, matches }) => (
                    <li key={host.id}>
                      <HomeHost host={host} listView={listView} privacyMode={privacyMode} matches={matches} controller={controller} connection={connections.get(host.id)} />
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </>
        )}
      </div>
    </div>
  );
}

/** Keep the same button and menus when switching between the Host card and row. */
function HomeHost({
  host,
  listView,
  privacyMode,
  matches,
  controller,
  connection,
}: {
  host: Host;
  listView: boolean;
  privacyMode: boolean;
  matches?: HostMatches;
  controller: HostsController;
  connection?: HostConnection;
}) {
  const { t } = useTranslation();
  const { actions } = controller;
  const entries = hostMenuEntries(host, actions, t);
  const shownName = workspaceHostName(host, privacyMode);
  const notes = shownNotes(host, privacyMode);
  return (
    <RowContextMenu entries={entries}>
      <div className="group/card relative">
        <button
          type="button"
          className={cn(
            "bg-background surface-specular hover:bg-accent hover:border-[var(--border-strong)] focus-visible:ring-ring/50 relative flex w-full min-w-0 items-center gap-3 rounded-lg border px-3 pr-9 text-left transition-[color,background-color,border-color,box-shadow,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.985] outline-none focus-visible:ring-[3px]",
            connection === "connected" && "border-success/35",
            listView ? "min-h-12 py-2" : "h-14",
          )}
          title={notes}
          onClick={() => actions.open(host)}
        >
          <span
            aria-hidden
            className={cn(
              "absolute inset-y-2 left-0 w-0.5 rounded-full transition-opacity duration-150",
              hueClasses[hostHue(host)].line,
              listView ? "opacity-80 group-hover/card:opacity-100" : "opacity-45 group-hover/card:opacity-100",
            )}
          />
          <HostMonogram host={host} size={listView ? "sm" : "md"}>
            {connection && !listView && <ConnectionDot state={connection} className="ring-background absolute -right-0.5 -bottom-0.5 size-2 ring-2" />}
          </HostMonogram>
          <span className={cn("min-w-0 flex-1", listView && "flex flex-wrap items-center gap-x-3 gap-y-1")}>
            <span className={cn("block min-w-0", listView && "grow basis-40")}>
              <span className="flex min-w-0 items-center gap-1.5 font-medium">
                <span className="truncate">{shownName === host.name ? <Highlighted text={host.name} indexes={matches?.name} /> : shownName}</span>
                <OpenSshMissing host={host} />
              </span>
              <span className="text-muted-foreground block truncate font-mono text-xs">
                {privacyMode ? privateTarget(host, true) : (
                  <>
                    <Highlighted text={host.user} indexes={matches?.user} />@<Highlighted text={host.address} indexes={matches?.address} />
                    {host.port === 22 ? "" : `:${host.port}`}
                  </>
                )}
              </span>
              {listView && notes && <span className="text-muted-foreground block truncate text-xs">{notes}</span>}
            </span>
            {listView && host.tags && host.tags.length > 0 && (
              <span className="flex min-w-0 max-w-full flex-wrap gap-1">
                {host.tags.map((tag) => (
                  <span key={tag} className="bg-muted text-muted-foreground max-w-full rounded-sm border px-1.5 py-0.5 text-xs [overflow-wrap:anywhere]">
                    {tag}
                  </span>
                ))}
              </span>
            )}
          </span>
          {listView ? (
            <span className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-xs">
              {connection && <ConnectionDot state={connection} />}
              {t(`tabs.status.${connection ?? "disconnected"}`)}
            </span>
          ) : connection && <span className="sr-only">{t(`tabs.status.${connection}`)}</span>}
        </button>
        <RowMoreMenu
          entries={entries}
          label={t("hosts.moreActions")}
          align="end"
          className="absolute top-1/2 right-1.5 -translate-y-1/2 opacity-0 transition-opacity duration-120 group-hover/card:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
        />
      </div>
    </RowContextMenu>
  );
}
