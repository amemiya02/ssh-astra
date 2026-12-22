import { isTauri } from "@tauri-apps/api/core";
import {
  ArrowDownUp,
  Bell,
  Cable,
  FolderOpen,
  HardDriveDownload,
  Keyboard,
  KeyRound,
  Palette,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Stethoscope,
  Terminal,
  Wifi,
  X,
  type LucideIcon,
} from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { hasActionableUpdate, useUpdates } from "@/features/updates/updatesStore";
import { currentPlatform } from "@/features/workspace/shortcuts";
import { cn } from "@/lib/utils";
import { settingsPageSections } from "./sections";
import { settingRows, shortcutRows, type SettingsCategory } from "./setting-rows";
import { filterSettingsRows } from "./settings-search";
import { SettingsViewContext } from "./settings-view";

const categoryIcons: Record<SettingsCategory, LucideIcon> = {
  appearance: Palette,
  terminal: Terminal,
  triggers: Sparkles,
  files: FolderOpen,
  connection: Wifi,
  transfers: ArrowDownUp,
  shortcuts: Keyboard,
  backup: HardDriveDownload,
  sshKeys: KeyRound,
  knownHosts: ShieldCheck,
  notifications: Bell,
  updates: RefreshCw,
  agentAccess: Cable,
  diagnostics: Stethoscope,
};

/** The rows this app shows; a row whose setting has no effect here is left out. */
function availableRows() {
  const mac = currentPlatform() === "mac";
  return [...Object.values(settingRows), ...shortcutRows.values()].filter((row) =>
    settingsPageSections.some(({ id }) => id === row.category) &&
    (row !== settingRows.openSshSync || isTauri()) && (row !== settingRows.optionAsMeta || mac) && (row !== settingRows.ctrlCCopies || !mac)
  );
}

/** The Settings tab. Every change applies at once and is saved to the settings file. */
export function SettingsPage() {
  const { t } = useTranslation();
  const pageId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [category, setCategory] = useState<SettingsCategory>("appearance");
  const [query, setQuery] = useState("");
  const hasUpdate = useUpdates((s) => hasActionableUpdate(s.status));
  const searching = query.trim().length > 0;
  const rows = useMemo(() => availableRows(), []);
  const visibleRows = useMemo(() => new Set(
    searching ? filterSettingsRows(rows, query) : rows.filter((row) => row.category === category),
  ), [category, query, rows, searching]);
  const visibleCategories = new Set([...visibleRows].map((row) => row.category));

  function updateQuery(value: string) {
    setQuery(value);
    if (contentRef.current) contentRef.current.scrollTop = 0;
  }

  return (
    <div className="@container bg-surface text-foreground flex h-full min-h-0 flex-col">
      <header className="shrink-0 border-b border-[var(--border-subtle)] px-6 py-4">
        <h2 className="text-lg font-semibold">{t("settings.title")}</h2>
        <p className="text-muted-foreground mt-0.5">{t("settings.lead")}</p>
        <div role="search" className="relative mt-3 max-w-md">
          <Search aria-hidden className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
          <Input
            ref={inputRef}
            type="search"
            aria-label={t("settings.search.placeholder")}
            placeholder={t("settings.search.placeholder")}
            value={query}
            onChange={(event) => updateQuery(event.target.value)}
            spellCheck={false}
            autoComplete="off"
            className="bg-background pl-9 pr-9 shadow-none [&::-webkit-search-cancel-button]:appearance-none"
          />
          {query && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("settings.search.clear")}
              className="absolute top-1/2 right-1.5 -translate-y-1/2"
              onClick={() => {
                updateQuery("");
                inputRef.current?.focus();
              }}
            >
              <X aria-hidden />
            </Button>
          )}
        </div>
      </header>
      <div className="flex min-h-0 flex-1 flex-col @[34rem]:flex-row">
        <nav
          aria-label={t("settings.search.categories")}
          className="bg-background/35 flex shrink-0 gap-1 overflow-auto border-b border-[var(--border-subtle)] p-2 @[34rem]:w-44 @[34rem]:flex-col @[34rem]:border-r @[34rem]:border-b-0"
        >
          {settingsPageSections.map(({ id }) => {
            const current = !searching && id === category;
            const Icon = categoryIcons[id];
            return (
              <Button
                key={id}
                type="button"
                variant="ghost"
                size="sm"
                aria-current={current || undefined}
                onClick={() => {
                  setCategory(id);
                  updateQuery("");
                }}
                className={cn(
                  "justify-start gap-2",
                  current
                    ? "bg-selected text-foreground ring-primary/20 font-medium ring-1 ring-inset"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon aria-hidden className={cn("size-3.5 shrink-0", current ? "text-primary" : "opacity-75")} />
                {t(`settings.sections.${id}`)}
                {id === "updates" && hasUpdate && (
                  <span aria-hidden data-update-dot className="bg-primary ml-auto size-2 shrink-0 rounded-full" />
                )}
              </Button>
            );
          })}
        </nav>
        <div ref={contentRef} className="min-w-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-2xl px-6 py-5">
            {visibleRows.size === 0 && (
              <p role="status" className="text-muted-foreground py-2">{t("settings.search.noResults")}</p>
            )}
            <SettingsViewContext.Provider value={{ visibleRows, searching }}>
              {settingsPageSections.map(({ id, Component }) => (
                <section
                  key={id}
                  hidden={!visibleCategories.has(id)}
                  aria-labelledby={`${pageId}-${id}`}
                  className="mb-6 last:mb-0"
                >
                  <h3 id={`${pageId}-${id}`} className="text-muted-foreground border-b border-[var(--border-subtle)] pb-1.5 text-xs font-semibold">
                    {t(`settings.sections.${id}`)}
                  </h3>
                  <div className="divide-y divide-[var(--border-subtle)]">
                    <Component />
                  </div>
                </section>
              ))}
            </SettingsViewContext.Provider>
          </div>
        </div>
      </div>
    </div>
  );
}
