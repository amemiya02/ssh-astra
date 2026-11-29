import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { readCommandError } from "@/lib/ipc/connect";
import { recognizeImportSource, type HostImportSource, type ImportFormat } from "@/lib/ipc/hosts";
import { pickOpenPath } from "@/lib/ipc/system";
import { formatsWithLayout, pathName, type SourceLayout } from "./import-sources";

/** A chosen file or folder whose content showed no source, waiting for the user to name one. */
interface Unrecognized {
  path: string;
  layout: SourceLayout;
}

/**
 * The import source picker: ~/.ssh/config, or a file or folder whose source is told by its content
 * (`recognizeImportSource`). When the content shows none, the user chooses one of the sources of
 * that layout for the same path.
 */
export function HostImportDialogContent({ onImport, onClose }: {
  /** Reads the source and shows its preview; closing this dialog meanwhile drops what it read. */
  onImport(source: HostImportSource): Promise<void>;
  onClose(): void;
}) {
  const { t, i18n } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unrecognized, setUnrecognized] = useState<Unrecognized | null>(null);
  const list = (layout: SourceLayout) => new Intl.ListFormat(i18n.language, { type: "unit" })
    .format(formatsWithLayout(layout).map((kind) => t(`hosts.import.${kind}.name`)));

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } finally {
      setBusy(false);
    }
  };

  const read = (source: HostImportSource) => run(async () => {
    try {
      await onImport(source);
    } catch (e) {
      setError(t(`hosts.import.${source.kind}.error`, { message: readCommandError(e).message }));
    }
  });

  const choose = (layout: SourceLayout) => run(async () => {
    const path = await pickOpenPath(layout === "folder"
      ? { title: t("hosts.import.folder.choose"), directory: true }
      : { title: t("hosts.import.file.choose") });
    if (!path) return;
    setUnrecognized(null);
    let format: ImportFormat | null;
    try {
      format = (await recognizeImportSource(path)).format;
    } catch (e) {
      setError(t("hosts.import.recognizeError", { name: pathName(path), message: readCommandError(e).message }));
      return;
    }
    if (!format) {
      setUnrecognized({ path, layout });
      return;
    }
    try {
      await onImport({ kind: format, path });
    } catch (e) {
      setError(t(`hosts.import.${format}.error`, { message: readCommandError(e).message }));
    }
  });

  return (
    <DialogContent
      showCloseButton={false}
      className="max-h-[calc(100vh-2rem)] max-w-[calc(100%-2rem)] overflow-y-auto p-5 sm:max-w-120"
    >
      <DialogHeader>
        <DialogTitle>{t("hosts.import.pickerTitle")}</DialogTitle>
        <DialogDescription>{t("hosts.import.chooseSource")}</DialogDescription>
      </DialogHeader>
      <div className="grid gap-3" aria-busy={busy}>
        <SourceButton label={t("hosts.import.sshConfig.action")} disabled={busy} onClick={() => void read({ kind: "sshConfig" })} />
        {(["file", "folder"] as const).map((layout) => (
          <SourceButton
            key={layout}
            id={`host-import-${layout}`}
            label={t(`hosts.import.${layout}.action`)}
            help={t(`hosts.import.${layout}.help`, { sources: list(layout) })}
            disabled={busy}
            onClick={() => void choose(layout)}
          />
        ))}
      </div>
      {unrecognized && (
        <section className="grid gap-3 border-t pt-3" aria-labelledby="host-import-unrecognized">
          <p id="host-import-unrecognized" role="alert" className="text-xs">
            {t("hosts.import.unrecognized", { name: pathName(unrecognized.path) })}
          </p>
          {formatsWithLayout(unrecognized.layout).map((kind) => (
            <SourceButton
              key={kind}
              id={`host-import-${kind}`}
              label={t(`hosts.import.${kind}.name`)}
              help={t(`hosts.import.${kind}.help`)}
              disabled={busy}
              onClick={() => void read({ kind, path: unrecognized.path })}
            />
          ))}
        </section>
      )}
      {error && <p role="alert" className="text-destructive text-xs">{error}</p>}
      <DialogFooter>
        <Button type="button" size="sm" variant="outline" onClick={onClose}>
          {t("hosts.cancel")}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

function SourceButton({ id, label, help, disabled, onClick }: {
  id?: string;
  label: string;
  help?: string;
  disabled: boolean;
  onClick(): void;
}) {
  return (
    <div className="grid gap-1.5">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="justify-start"
        disabled={disabled}
        aria-describedby={help ? `${id}-help` : undefined}
        onClick={onClick}
      >
        {label}
      </Button>
      {help && <p id={`${id}-help`} className="text-muted-foreground text-xs">{help}</p>}
    </div>
  );
}
