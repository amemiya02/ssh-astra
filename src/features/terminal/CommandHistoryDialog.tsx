import { X } from "lucide-react";
import { useEffect, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import { Button } from "@/components/ui/button";
import { Command, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import { clearCommandHistory, listCommandHistory, removeCommandHistory, type HistoryEntry } from "@/lib/ipc/command-history";
import type { HostId } from "@/lib/ipc/hosts";
import { rankHistory } from "./history-suggestion";

interface Props {
  hostId: HostId | undefined;
  onClose(): void;
  onCloseAutoFocus(event: Event): void;
  onPaste(command: string): "promptUnavailable" | "unsafePaste" | undefined;
}

export function CommandHistoryDialog({ hostId, onClose, onCloseAutoFocus, onPaste }: Props) {
  const { t } = useTranslation();
  return (
    <Dialog open={hostId !== undefined} onOpenChange={(open) => !open && onClose()}>
      {hostId !== undefined && (
        <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
          <DialogHeader>
            <DialogTitle>{t("terminal.commandHistory.title")}</DialogTitle>
            <DialogDescription>{t("terminal.commandHistory.description")}</DialogDescription>
          </DialogHeader>
          <HistoryList key={hostId} hostId={hostId} onPaste={onPaste} />
        </DialogContent>
      )}
    </Dialog>
  );
}

type HistoryError = "loadFailed" | "clearFailed" | "removeFailed" | "promptUnavailable" | "unsafePaste";

function HistoryList({ hostId, onPaste }: { hostId: HostId; onPaste: Props["onPaste"] }) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const [commands, setCommands] = useState<HistoryEntry[] | null>(null);
  // Ranks by the time the list was read, so rows keep their places while the dialog is open.
  const [readAt, setReadAt] = useState(0);
  const [query, setQuery] = useState("");
  // The highlighted row's place in `matches`.
  const [selected, setSelected] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState<HistoryError | null>(null);

  useEffect(() => {
    let active = true;
    void listCommandHistory(hostId).then(
      (history) => {
        if (!active) return;
        setReadAt(Date.now());
        setCommands(history);
      },
      () => {
        if (!active) return;
        setCommands([]);
        setError("loadFailed");
      },
    );
    return () => { active = false; };
  }, [hostId]);

  const clear = async () => {
    setClearing(true);
    setError(null);
    try {
      await clearCommandHistory(hostId);
      setCommands([]);
      setConfirming(false);
    } catch {
      setError("clearFailed");
    } finally {
      setClearing(false);
    }
  };

  const remove = async (command: string) => {
    setError(null);
    try {
      await removeCommandHistory(hostId, command);
      setCommands((current) => current?.filter((entry) => entry.command !== command) ?? null);
    } catch {
      setError("removeFailed");
    }
  };

  // The order inline suggestions use. Search reads the real text; rows show what privacy mode shows.
  const matches = rankHistory(commands ?? [], query.trim(), readAt);
  const status = commands === null ? "loading" : !commands.length ? "empty" : "noMatches";
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Delete" || !event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || clearing) return;
    const entry = matches[Number(selected)];
    if (!selected || !entry) return;
    event.preventDefault();
    void remove(entry.command);
  };
  return (
    <>
      <Command shouldFilter={false} value={selected} onValueChange={setSelected} onKeyDown={onKeyDown}>
        <CommandInput placeholder={t("terminal.commandHistory.search")} aria-label={t("terminal.commandHistory.search")} value={query} onValueChange={setQuery} autoFocus />
        <CommandList className="mt-2">
          {matches.map(({ command }, index) => {
            const shown = privacy.text(command);
            return (
              <CommandItem key={command} value={String(index)} onSelect={() => {
                setError(onPaste(command) ?? null);
              }} className="group font-mono" disabled={clearing}>
                <span className="min-w-0 flex-1 truncate whitespace-pre" dir="ltr" title={shown}>{shown}</span>
                <IconButton label={t("terminal.commandHistory.remove")} shortcut="Shift+Delete" tooltipSide="left" tabIndex={-1}
                  className="-my-1 opacity-0 group-hover:opacity-100 group-data-[selected=true]:opacity-100"
                  onClick={(event) => {
                    // A click on the row itself pastes the command.
                    event.stopPropagation();
                    void remove(command);
                  }}>
                  <X />
                </IconButton>
              </CommandItem>
            );
          })}
          {!matches.length && !error && <p role="status" className="text-muted-foreground px-2 py-4 text-sm">{t(`terminal.commandHistory.${status}`)}</p>}
        </CommandList>
      </Command>
      {error && <p role="alert" className="text-destructive text-sm">{t(`terminal.commandHistory.${error}`)}</p>}
      <DialogFooter>
        {confirming && (
          <Button variant="outline" size="sm" disabled={clearing} onClick={() => setConfirming(false)}>
            {t("terminal.commandHistory.cancel")}
          </Button>
        )}
        <Button variant={confirming ? "destructive" : "outline"} size="sm"
          disabled={commands === null || clearing || (!commands.length && error !== "loadFailed" && !confirming)}
          onClick={() => confirming ? void clear() : setConfirming(true)}>
          {t(confirming ? "terminal.commandHistory.confirmClear" : "terminal.commandHistory.clear")}
        </Button>
      </DialogFooter>
    </>
  );
}
