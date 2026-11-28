import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { formatSize } from "@/features/files/fileList";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import { readCommandError } from "@/lib/ipc/connect";
import type { HostFiles, RunningDurable } from "@/lib/ipc/durable";
import type { Host } from "@/lib/ipc/hosts";

/** Loading, the loaded value, or why loading failed. */
type Loaded<T> = { state: "loading" } | { state: "loaded"; value: T } | { state: "failed"; message: string };

/** Runs `load` on mount and on `reload()`. */
function useLoaded<T>(load: () => Promise<T>) {
  const [loaded, setLoaded] = useState<Loaded<T>>({ state: "loading" });
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });
  const reload = useCallback(async () => {
    try {
      const value = await loadRef.current();
      setLoaded({ state: "loaded", value });
    } catch (e) {
      setLoaded({ state: "failed", message: readCommandError(e).message });
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  return [loaded, reload] as const;
}

/**
 * The Durable Terminals running on a Host (Host menu, ADR 0004): attach to one in a tab, or end it.
 * `list` connects first; a question it asks shows in the controller's prompt dialog.
 */
export function DurableTerminalsDialogContent({ host, list, end, attach, onClose }: {
  host: Host;
  list(): Promise<RunningDurable[]>;
  end(id: string): Promise<void>;
  attach(id: string): void;
  onClose(): void;
}) {
  const { t, i18n } = useTranslation();
  const privacy = usePrivacy();
  const [loaded, reload] = useLoaded(list);
  const [ending, setEnding] = useState<string | null>(null);
  const [endError, setEndError] = useState<string | null>(null);
  const time = (ms: number) => new Date(ms).toLocaleString(i18n.language, { dateStyle: "medium", timeStyle: "short" });

  const endOne = async (id: string) => {
    setEnding(id);
    setEndError(null);
    try {
      await end(id);
    } catch (e) {
      setEndError(t("hosts.durableTerminals.endFailed", { message: readCommandError(e).message }));
    }
    await reload();
    setEnding(null);
  };

  return (
    <DialogContent className="max-w-[calc(100%-2rem)] p-5 sm:max-w-130">
      <DialogHeader>
        <DialogTitle>{t("hosts.durableTerminals.title", { host: privacy.hostName(host) })}</DialogTitle>
        <DialogDescription>{t("hosts.durableTerminals.description")}</DialogDescription>
      </DialogHeader>
      {loaded.state === "loading" && <p role="status" className="text-muted-foreground text-sm">{t("hosts.durableTerminals.loading")}</p>}
      {loaded.state === "failed" && (
        <p role="alert" className="text-destructive text-sm">{t("hosts.durableTerminals.failed", { message: privacy.text(loaded.message) })}</p>
      )}
      {loaded.state === "loaded" && (loaded.value.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t("hosts.durableTerminals.empty")}</p>
      ) : (
        <ul className="divide-border max-h-80 divide-y overflow-y-auto rounded-md border">
          {loaded.value.map((terminal) => (
            <li key={terminal.id} className="flex items-center gap-3 px-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm">{t("hosts.durableTerminals.started", { time: time(terminal.startedAt) })}</p>
                <p className="text-muted-foreground truncate text-xs">
                  {terminal.attached ? t("hosts.durableTerminals.attached") : t("hosts.durableTerminals.detached")}
                  {" · "}
                  {t("hosts.durableTerminals.pid", { pid: terminal.pid })}
                  {" · "}
                  <span className="font-mono">{terminal.id}</span>
                </p>
              </div>
              <Button type="button" variant="outline" size="sm" disabled={ending !== null} onClick={() => {
                attach(terminal.id);
                onClose();
              }}>
                {t("hosts.durableTerminals.attach")}
              </Button>
              <Button type="button" variant="destructive" size="sm" disabled={ending !== null} onClick={() => void endOne(terminal.id)}>
                {t("hosts.durableTerminals.end")}
              </Button>
            </li>
          ))}
        </ul>
      ))}
      {endError && <p role="alert" className="text-destructive text-sm">{privacy.text(endError)}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" disabled={loaded.state === "loading"} onClick={() => void reload()}>
          {t("hosts.durableTerminals.refresh")}
        </Button>
        <Button type="button" size="sm" onClick={onClose}>{t("hosts.durableTerminals.close")}</Button>
      </DialogFooter>
    </DialogContent>
  );
}

/**
 * "Clear app files on this Host" (Host menu): first shows what SSH Astra keeps in `~/.sshastra`
 * there and how many Durable Terminals would end, then clears it.
 */
export function HostAppFilesDialogContent({ host, load, clear, onCleared, onClose }: {
  host: Host;
  load(): Promise<HostFiles>;
  clear(): Promise<void>;
  onCleared(dir: string): void;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const [loaded] = useLoaded(load);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);
  const files = loaded.state === "loaded" ? loaded.value : undefined;
  const empty = files !== undefined && files.files.length === 0 && files.terminals.length === 0;

  const clearAll = async () => {
    if (!files) return;
    setClearing(true);
    setClearError(null);
    try {
      await clear();
      onCleared(files.dir);
    } catch (e) {
      setClearError(t("hosts.appFiles.clearFailed", { message: readCommandError(e).message }));
      setClearing(false);
    }
  };

  return (
    <DialogContent showCloseButton={false} className="max-w-[calc(100%-2rem)] p-5 sm:max-w-130">
      <DialogHeader>
        <DialogTitle>{t("hosts.appFiles.title", { host: privacy.hostName(host) })}</DialogTitle>
        <DialogDescription>{t("hosts.appFiles.description")}</DialogDescription>
      </DialogHeader>
      {loaded.state === "loading" && <p role="status" className="text-muted-foreground text-sm">{t("hosts.appFiles.loading")}</p>}
      {loaded.state === "failed" && (
        <p role="alert" className="text-destructive text-sm">{t("hosts.appFiles.failed", { message: privacy.text(loaded.message) })}</p>
      )}
      {files && (empty ? (
        <p className="text-muted-foreground text-sm">{t("hosts.appFiles.empty")}</p>
      ) : (
        <div className="flex min-w-0 flex-col gap-2">
          <p className="truncate font-mono text-xs">{files.dir}</p>
          {files.files.length > 0 && (
            <ul className="divide-border max-h-60 divide-y overflow-y-auto rounded-md border">
              {files.files.map((file) => (
                <li key={file.path} className="flex items-center gap-3 px-3 py-1.5 text-xs">
                  <span className="min-w-0 flex-1 truncate font-mono">{file.path}</span>
                  <span className="text-muted-foreground shrink-0 tabular-nums">{formatSize(file.size)}</span>
                </li>
              ))}
            </ul>
          )}
          {files.terminals.length > 0 && (
            <p className="text-sm">{t("hosts.appFiles.running", { count: files.terminals.length })}</p>
          )}
        </div>
      ))}
      {clearError && <p role="alert" className="text-destructive text-sm">{privacy.text(clearError)}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" autoFocus onClick={onClose}>{t("hosts.appFiles.cancel")}</Button>
        <Button type="button" variant="destructive" size="sm" disabled={!files || empty || clearing} onClick={() => void clearAll()}>
          {t("hosts.appFiles.clear")}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
