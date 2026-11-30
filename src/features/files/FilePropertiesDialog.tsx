import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Calculator, Copy, LoaderCircle, X } from "lucide-react";
import { IconButton } from "@/components/IconButton";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { copyTextWithToast } from "@/features/toasts/copyFeedback";
import { readCommandError, type CommandError } from "@/lib/ipc/connect";
import type { FileChecksum, FileEntry, FileProperties } from "@/lib/ipc/files";
import type { FileBrowserStore } from "./fileBrowsers";
import { operationErrorText } from "./fileErrors";
import { formatPermissions, formatSize, octalMode } from "./fileList";

type Checksum =
  | { state: "idle" | "calculating" }
  | { state: "complete"; checksum: FileChecksum }
  | { state: "failed"; error: CommandError };

/**
 * Properties of the entry `entry` of the folder `directory` shown in a remote panel: kind, size
 * (a folder's on request, worked out by the Host), time, mode, owner and group with their names,
 * the free space where it lives, and a file's SHA-256 on request.
 */
export function FilePropertiesDialog({
  store,
  entry,
  directory,
  onClose,
}: {
  store: FileBrowserStore;
  entry: FileEntry;
  directory: string;
  onClose(): void;
}) {
  const { t, i18n } = useTranslation();
  const [details, setDetails] = useState<FileProperties | null>(null);
  const [checksum, setChecksum] = useState<Checksum>({ state: "idle" });
  const scan = useRef<AbortController | null>(null);
  const folderSize = useStore(store, (s) => s.folderSizes.get(entry.name));
  // Folder sizes are of the folder shown: the dialog closes once the panel shows another, so
  // nothing it shows (or works out) can be of a same-named entry elsewhere.
  const shown = useStore(store, (s) => s.path);
  const left = shown !== directory;
  useEffect(() => {
    if (left) onClose();
  }, [left, onClose]);
  const canChecksum = useStore(store, (s) => s.canChecksum);
  const dateFormat = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium", timeStyle: "medium" }),
    [i18n.language],
  );

  useEffect(() => {
    let live = true;
    void store.getState().properties(directory, entry.name, entry.uid ?? null, entry.gid ?? null).then((found) => {
      if (live) setDetails(found);
    });
    return () => {
      live = false;
      scan.current?.abort();
    };
  }, [store, entry, directory]);

  const calculateChecksum = async () => {
    const controller = new AbortController();
    scan.current = controller;
    setChecksum({ state: "calculating" });
    try {
      const result = await store.getState().checksum(directory, entry.name, controller.signal);
      if (controller.signal.aborted) return;
      setChecksum(result === null ? { state: "idle" } : { state: "complete", checksum: result });
    } catch (error) {
      if (!controller.signal.aborted) setChecksum({ state: "failed", error: readCommandError(error) });
    }
  };
  const cancelChecksum = () => {
    scan.current?.abort();
    scan.current = null;
    setChecksum({ state: "idle" });
  };

  const unknown = t("files.properties.unknown");
  const loading = t("files.properties.loading");
  const id = (name: string | null | undefined, value: number | null | undefined) => {
    if (details === null) return loading;
    if (value === null || value === undefined) return unknown;
    return name ? t("files.properties.named", { name, id: value }) : String(value);
  };
  const file = entry.kind === "file" || (entry.kind === "symlink" && entry.linkTarget === "file");

  let size: ReactNode = null;
  if (entry.kind === "file") {
    size = t("files.properties.bytes", { size: formatSize(entry.size), bytes: entry.size.toLocaleString(i18n.language) });
  } else if (entry.kind === "dir") {
    if (folderSize?.state === "complete") {
      size = t("files.properties.bytes", {
        size: formatSize(folderSize.bytes), bytes: folderSize.bytes.toLocaleString(i18n.language),
      });
    } else if (folderSize?.state === "calculating") {
      size = (
        <Busy label={t("files.folderSize.calculating", { name: entry.name })}
          cancel={t("files.folderSize.cancel", { name: entry.name })}
          onCancel={() => store.getState().cancelFolderSize(entry.name)} />
      );
    } else {
      size = (
        <span className="flex flex-wrap items-center gap-2">
          {folderSize?.state === "failed" && (
            <span role="alert" className="text-destructive">{operationErrorText(t, folderSize.error)}</span>
          )}
          <Button size="xs" variant="outline" onClick={() => void store.getState().calculateFolderSize(entry.name)}>
            <Calculator />{t("files.properties.calculate")}
          </Button>
        </span>
      );
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-[calc(100%-2rem)] gap-3 p-5 sm:max-w-120">
        <DialogHeader>
          <DialogTitle className="break-all">{t("files.properties.title", { name: entry.name })}</DialogTitle>
          <DialogDescription className="sr-only">{t("files.properties.description")}</DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-[max-content_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2 text-sm">
          <Row label={t("files.properties.location")}><span className="font-mono text-xs break-all">{directory}</span></Row>
          <Row label={t("files.properties.kind")}>{t(`files.properties.kinds.${entry.kind}`)}</Row>
          {size !== null && <Row label={t("files.properties.size")}>{size}</Row>}
          <Row label={t("files.properties.modified")}>
            {entry.modified === null ? unknown : dateFormat.format(entry.modified * 1000)}
          </Row>
          <Row label={t("files.properties.permissions")}>
            {entry.permissions === null ? unknown : (
              <span className="font-mono text-xs">{formatPermissions(entry)} ({octalMode(entry.permissions)})</span>
            )}
          </Row>
          <Row label={t("files.properties.owner")}>{id(details?.owner, entry.uid)}</Row>
          <Row label={t("files.properties.group")}>{id(details?.group, entry.gid)}</Row>
          <Row label={t("files.properties.freeSpace")}>
            {details === null ? loading : details.disk === null ? unknown : t("files.properties.freeOf", {
              free: formatSize(details.disk.available), total: formatSize(details.disk.total),
            })}
          </Row>
          {file && canChecksum && (
            <Row label={t("files.properties.sha256")}>
              {checksum.state === "calculating" ? (
                <Busy label={t("files.properties.checksumCalculating")} cancel={t("files.properties.checksumCancel")}
                  onCancel={cancelChecksum} />
              ) : checksum.state === "complete" ? (
                <span className="flex items-start gap-1">
                  <span className="font-mono text-xs break-all select-text">{checksum.checksum.sha256}</span>
                  <IconButton label={t("files.properties.checksumCopy")} className="size-6 shrink-0"
                    onClick={() => void copyTextWithToast(checksum.checksum.sha256).catch(() => undefined)}>
                    <Copy />
                  </IconButton>
                </span>
              ) : (
                <span className="flex flex-wrap items-center gap-2">
                  {checksum.state === "failed" && (
                    <span role="alert" className="text-destructive">{operationErrorText(t, checksum.error)}</span>
                  )}
                  <Button size="xs" variant="outline" onClick={() => void calculateChecksum()}>
                    <Calculator />{t("files.properties.calculate")}
                  </Button>
                </span>
              )}
            </Row>
          )}
        </dl>
        <DialogFooter>
          <Button size="sm" variant="outline" onClick={onClose}>{t("files.properties.close")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

function Busy({ label, cancel, onCancel }: { label: string; cancel: string; onCancel(): void }) {
  return (
    <span className="text-muted-foreground inline-flex items-center gap-1">
      <span role="status">{label}</span>
      <LoaderCircle className="size-3 motion-safe:animate-spin" aria-hidden />
      <IconButton label={cancel} className="size-6" onClick={onCancel}><X /></IconButton>
    </span>
  );
}
