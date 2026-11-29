import { isTauri } from "@tauri-apps/api/core";
import { useId, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { SegmentedControl } from "@/components/SegmentedControl";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { usePaletteActions } from "@/features/palette/palette-actions";
import { refreshSnippetLibraries } from "@/features/snippets/snippet-library";
import { showToast } from "@/features/toasts/toastStore";
import type { RestoreEntry, RestorePreview } from "@/lib/ipc/backup";
import { backupFlow, passphraseProblem, type BackupFlow, type BackupStep } from "./backup-flow";

const errorKinds = new Set([
  "backupWrongPassphrase", "backupNotABackup", "backupNewerVersion", "backupUnsupported", "backupTooLarge",
  "backupPassphraseTooShort", "backupNotOpen",
]);

function ErrorText({ kind }: { kind: string | null }) {
  const { t } = useTranslation();
  if (!kind) return null;
  const known = errorKinds.has(kind) ? kind : "unknown";
  return <p role="alert" className="text-destructive text-xs">{t(`backup.errors.${known as "unknown"}`)}</p>;
}

/** Export: a new passphrase typed twice, then the file to write. */
function ExportDialog({ step, flow }: { step: Extract<BackupStep, { type: "export" }>; flow: BackupFlow }) {
  const { t } = useTranslation();
  const id = useId();
  const [passphrase, setPassphrase] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [tried, setTried] = useState(false);
  const problem = passphraseProblem(passphrase, confirmation);
  return (
    <form className="flex flex-col gap-3" onSubmit={(event) => {
      event.preventDefault();
      setTried(true);
      if (problem) return;
      void flow.exportBackup(passphrase).then((done) => {
        if (done) showToast((tr) => tr("backup.export.done"));
      });
    }}>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-passphrase`}>{t("backup.export.passphrase")}</Label>
        <Input id={`${id}-passphrase`} type="password" autoComplete="new-password" autoFocus value={passphrase}
          onChange={(event) => setPassphrase(event.target.value)} />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-confirm`}>{t("backup.export.confirm")}</Label>
        <Input id={`${id}-confirm`} type="password" autoComplete="new-password" value={confirmation}
          onChange={(event) => setConfirmation(event.target.value)} />
      </div>
      <p className="text-muted-foreground text-xs">{t("backup.export.hint")}</p>
      {tried && problem && <p role="alert" className="text-destructive text-xs">{t(`backup.export.${problem}`)}</p>}
      <ErrorText kind={step.error} />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => flow.cancel()}>{t("backup.cancel")}</Button>
        <Button type="submit" disabled={step.busy}>{t("backup.export.submit")}</Button>
      </DialogFooter>
    </form>
  );
}

/** The passphrase of the Backup being restored. */
function UnlockDialog({ step, flow }: { step: Extract<BackupStep, { type: "unlock" }>; flow: BackupFlow }) {
  const { t } = useTranslation();
  const id = useId();
  const [passphrase, setPassphrase] = useState("");
  return (
    <form className="flex flex-col gap-3" onSubmit={(event) => {
      event.preventDefault();
      if (passphrase) void flow.unlock(passphrase);
    }}>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-passphrase`}>{t("backup.export.passphrase")}</Label>
        <Input id={`${id}-passphrase`} type="password" autoComplete="off" autoFocus value={passphrase}
          onChange={(event) => setPassphrase(event.target.value)} />
      </div>
      <p className="text-muted-foreground truncate text-xs" title={step.path}>{step.path}</p>
      <ErrorText kind={step.error} />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => flow.cancel()}>{t("backup.cancel")}</Button>
        <Button type="submit" disabled={step.busy || !passphrase}>{t("backup.restore.unlock")}</Button>
      </DialogFooter>
    </form>
  );
}

function EntryList({ title, entries, children }: { title: string; entries: RestoreEntry[]; children?: (entry: RestoreEntry) => ReactNode }) {
  const { t } = useTranslation();
  if (entries.length === 0) return null;
  return (
    <section className="flex flex-col gap-1">
      <h4 className="text-xs font-semibold">{title}</h4>
      <ul className="flex flex-col gap-0.5 text-xs">
        {entries.map((entry) => (
          <li key={`${entry.kind}:${entry.id}`} className="flex min-w-0 items-center gap-2">
            {children ? children(entry) : (
              <>
                <span className="text-muted-foreground shrink-0">{t(`backup.kinds.${entry.kind as "host"}`)}</span>
                <span className="truncate">{entry.name}</span>
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function hasChanges(preview: RestorePreview): boolean {
  return preview.added.length + preview.changed.length + preview.removed.length + preview.conflicts.length +
    preview.settings.length > 0;
}

/** What the chosen restore mode changes, and the user's answers. */
function PreviewDialog({ step, flow }: { step: Extract<BackupStep, { type: "preview" }>; flow: BackupFlow }) {
  const { t, i18n } = useTranslation();
  const preview = step.mode === "merge" ? step.opened.merge : step.opened.replace;
  const date = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium", timeStyle: "short" }).format(step.opened.writtenAt),
    [i18n.language, step.opened.writtenAt],
  );
  const taken = (entry: RestoreEntry) => step.takeBackup.some((k) => k.kind === entry.kind && k.id === entry.id);
  return (
    <form className="flex min-h-0 flex-col gap-3" onSubmit={(event) => {
      event.preventDefault();
      void flow.restore().then((done) => {
        if (!done) return;
        refreshSnippetLibraries();
        showToast((tr) => tr("backup.restore.done"));
      });
    }}>
      <p className="text-muted-foreground text-xs">{t("backup.restore.made", { device: step.opened.writtenBy, date })}</p>
      <div className="flex flex-col gap-1.5">
        <SegmentedControl
          label={t("backup.restore.mode")}
          value={step.mode}
          options={[
            { value: "merge", label: t("backup.restore.merge") },
            { value: "replace", label: t("backup.restore.replace") },
          ]}
          onChange={(mode) => flow.setMode(mode)}
        />
        <p className="text-muted-foreground text-xs">
          {t(step.mode === "merge" ? "backup.restore.mergeDescription" : "backup.restore.replaceDescription")}
        </p>
      </div>
      <div className="-mx-1 flex max-h-72 min-h-0 flex-col gap-3 overflow-y-auto px-1">
        {!hasChanges(preview) && <p role="status" className="text-xs">{t("backup.restore.nothing")}</p>}
        <EntryList title={t("backup.restore.added", { count: preview.added.length })} entries={preview.added} />
        <EntryList title={t("backup.restore.changed", { count: preview.changed.length })} entries={preview.changed} />
        <EntryList title={t("backup.restore.removed", { count: preview.removed.length })} entries={preview.removed} />
        {preview.conflicts.length > 0 && (
          <EntryList title={t("backup.restore.conflicts", { count: preview.conflicts.length })} entries={preview.conflicts}>
            {(entry) => (
              <>
                <Checkbox
                  id={`backup-conflict-${entry.kind}-${entry.id}`}
                  checked={taken(entry)}
                  onCheckedChange={() => flow.toggleConflict({ kind: entry.kind, id: entry.id })}
                />
                <Label htmlFor={`backup-conflict-${entry.kind}-${entry.id}`} className="min-w-0 text-xs font-normal">
                  <span className="truncate">{t("backup.restore.useBackup", { kind: t(`backup.kinds.${entry.kind as "host"}`), name: entry.name })}</span>
                </Label>
              </>
            )}
          </EntryList>
        )}
        {preview.conflicts.length > 0 && <p className="text-muted-foreground text-xs">{t("backup.restore.conflictsHint")}</p>}
        {preview.clashes.length > 0 && (
          <section className="flex flex-col gap-1.5">
            <p className="text-xs">{t("backup.restore.clashes", { names: preview.clashes.join(", ") })}</p>
            <SegmentedControl
              label={t("backup.restore.clash")}
              value={step.clash}
              options={[
                { value: "skip", label: t("backup.restore.skip") },
                { value: "rename", label: t("backup.restore.rename") },
              ]}
              onChange={(clash) => flow.setClash(clash)}
            />
          </section>
        )}
        {preview.settings.length > 0 && <p className="text-xs">{t("backup.restore.settings", { count: preview.settings.length })}</p>}
        {preview.notices.length > 0 && (
          <section className="flex flex-col gap-1">
            <h4 className="text-xs font-semibold">{t("backup.restore.notices")}</h4>
            <ul className="text-muted-foreground flex flex-col gap-0.5 text-xs">
              {preview.notices.map((notice) => (
                <li key={`${notice.key.kind}:${notice.key.id}:${notice.problem}`}>
                  {t(`backup.notices.${notice.problem}`, { name: notice.name })}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      <p className="text-muted-foreground text-xs">{t("backup.restore.local")}</p>
      <ErrorText kind={step.error} />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => flow.cancel()}>{t("backup.cancel")}</Button>
        <Button type="submit" disabled={step.busy || !hasChanges(preview)}>{t("backup.restore.submit")}</Button>
      </DialogFooter>
    </form>
  );
}

/** The export and restore dialogs, mounted once per Window (`App`). */
export function BackupDialogs({ flow = backupFlow }: { flow?: typeof backupFlow }) {
  const { t } = useTranslation();
  const state = useStore(flow);
  const { step } = state;
  const open = step.type !== "idle";
  const title = step.type === "export" ? t("backup.export.title") : t("backup.restore.title");
  const description = step.type === "export"
    ? t("backup.export.description")
    : step.type === "unlock" ? t("backup.restore.unlockDescription") : null;
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) state.cancel(); }}>
      <DialogContent showCloseButton={false} className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description ? <DialogDescription>{description}</DialogDescription> : <DialogDescription className="sr-only">{title}</DialogDescription>}
        </DialogHeader>
        {step.type === "export" && <ExportDialog step={step} flow={state} />}
        {step.type === "unlock" && <UnlockDialog key={step.path} step={step} flow={state} />}
        {step.type === "preview" && <PreviewDialog step={step} flow={state} />}
      </DialogContent>
    </Dialog>
  );
}

/** Palette actions `backup.export` and `backup.restore`. */
export function BackupPaletteActions() {
  const { t } = useTranslation();
  usePaletteActions(useMemo(() => {
    if (!isTauri()) return [];
    return [
      { id: "backup.export", title: t("backup.export.action"), run: () => backupFlow.getState().startExport() },
      { id: "backup.restore", title: t("backup.restore.action"), run: () => void backupFlow.getState().startRestore() },
    ];
  }, [t]));
  return null;
}
