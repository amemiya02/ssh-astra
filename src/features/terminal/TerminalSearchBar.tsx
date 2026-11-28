import { CaseSensitive, ChevronDown, ChevronUp, Regex, WholeWord, X } from "lucide-react";
import type { Ref } from "react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { invalidSearchQuery, type TerminalSearchOption, type TerminalSearchOptions } from "./terminal-search";

export type SearchDirection = "next" | "previous";

/** Where the current match is; `count` 0 means no match, `index` is -1 when none is selected. */
export interface SearchResults {
  index: number;
  count: number;
}

const optionButtons = [
  { option: "searchCaseSensitive", label: "terminal.search.caseSensitive", Icon: CaseSensitive },
  { option: "searchWholeWord", label: "terminal.search.wholeWord", Icon: WholeWord },
  { option: "searchRegex", label: "terminal.search.regex", Icon: Regex },
] as const;

interface TerminalSearchBarProps {
  inputRef?: Ref<HTMLInputElement>;
  query: string;
  onQueryChange(query: string): void;
  /** Saved in the `terminal` settings section; `onToggleOption` flips one. */
  options: TerminalSearchOptions;
  onToggleOption(option: TerminalSearchOption): void;
  results: SearchResults | null;
  /** `incremental` is a search as you type: it may stay on the current match. */
  onFind(query: string, direction: SearchDirection, incremental?: boolean): void;
  onClose(): void;
}

/**
 * Find in the Terminal's scrollback, floating at its top right. Enter finds the
 * next match, Shift+Enter the previous one, Escape closes and returns to the Terminal.
 * Match case, whole word and regular expression toggle beside the matches count;
 * a regular expression that does not compile is reported there and searches nothing.
 */
export function TerminalSearchBar({
  inputRef, query, onQueryChange, options, onToggleOption, results, onFind, onClose,
}: TerminalSearchBarProps) {
  const { t } = useTranslation();
  const invalid = invalidSearchQuery(query, options);

  let status = "";
  if (invalid) {
    status = t("terminal.search.invalidRegex");
  } else if (query && results) {
    status =
      results.count === 0
        ? t("terminal.search.noResults")
        : t("terminal.search.results", { current: Math.max(results.index, 0) + 1, count: results.count });
  }

  return (
    <div
      role="search"
      className="bg-popover shadow-overlay absolute top-2 right-3 z-10 flex items-center gap-0.5 rounded-lg border p-1"
    >
      <Input
        ref={inputRef}
        aria-label={t("terminal.search.label")}
        placeholder={t("terminal.search.placeholder")}
        className="h-6.5 w-48 font-mono text-xs"
        value={query}
        aria-invalid={invalid || undefined}
        autoFocus
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => {
          onQueryChange(event.target.value);
          onFind(event.target.value, "next", true);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            onFind(query, event.shiftKey ? "previous" : "next");
          } else if (event.key === "Escape") {
            event.preventDefault();
            onClose();
          }
        }}
      />
      {optionButtons.map(({ option, label, Icon }) => (
        <IconButton key={option} label={t(label)} aria-pressed={options[option]}
          className={cn(options[option] && "bg-accent text-foreground")}
          onClick={() => onToggleOption(option)}>
          <Icon />
        </IconButton>
      ))}
      <span aria-live="polite" className={cn(
        "min-w-16 px-1.5 text-center text-xs tabular-nums",
        invalid ? "text-destructive" : "text-muted-foreground",
      )}>
        {status}
      </span>
      <IconButton label={t("terminal.search.previous")} shortcut="⇧↵" onClick={() => onFind(query, "previous")}>
        <ChevronUp />
      </IconButton>
      <IconButton label={t("terminal.search.next")} shortcut="↵" onClick={() => onFind(query, "next")}>
        <ChevronDown />
      </IconButton>
      <IconButton label={t("terminal.search.close")} shortcut="Esc" onClick={onClose}>
        <X />
      </IconButton>
    </div>
  );
}
