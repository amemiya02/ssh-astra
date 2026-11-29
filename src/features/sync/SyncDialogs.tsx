import { isTauri } from "@tauri-apps/api/core";
import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { usePaletteActions } from "@/features/palette/palette-actions";
import { syncNow } from "@/lib/ipc/sync";
import { syncFailureKey, useSync, type SyncSetup, type SyncState } from "./sync-store";

function ErrorText({ kind }: { kind: string | null }) {
  const { t } = useTranslation();
  if (!kind) return null;
  return <p role="alert" className="text-destructive text-xs">{t(syncFailureKey(kind))}</p>;
}

function PassphraseField({ id, label, value, onChange, autoFocus, autoComplete }: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoFocus?: boolean;
  autoComplete: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} type="password" autoComplete={autoComplete} autoFocus={autoFocus} value={value}
        onChange={(event) => onChange(event.target.value)} />
    </div>
  );
}

/** The target's existing passphrase (joining), or the one for a locked target. */
function OnePassphrase({ step, sync, submit, action }: {
  step: Extract<SyncSetup, { type: "join" | "unlock" }>;
  sync: SyncState;
  submit: (passphrase: string) => void;
  action: string;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [passphrase, setPassphrase] = useState("");
  return (
    <form className="flex flex-col gap-3" onSubmit={(event) => {
      event.preventDefault();
      if (passphrase) submit(passphrase);
    }}>
      <PassphraseField id={id} label={t("sync.setup.passphrase")} value={passphrase} onChange={setPassphrase}
        autoFocus autoComplete="off" />
      {step.type === "join" && <p className="text-muted-foreground truncate text-xs" title={step.target.path}>{step.target.path}</p>}
      <ErrorText kind={step.error} />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => sync.cancel()}>{t("sync.cancel")}</Button>
        <Button type="submit" disabled={step.busy || !passphrase}>{action}</Button>
      </DialogFooter>
    </form>
  );
}

/** A new passphrase, typed twice, for a target that holds no sync file yet. */
function CreatePassphrase({ step, sync }: { step: Extract<SyncSetup, { type: "create" }>; sync: SyncState }) {
  const { t } = useTranslation();
  const id = useId();
  const [passphrase, setPassphrase] = useState("");
  const [confirmation, setConfirmation] = useState("");
  return (
    <form className="flex flex-col gap-3" onSubmit={(event) => {
      event.preventDefault();
      void sync.create(passphrase, confirmation);
    }}>
      <PassphraseField id={`${id}-passphrase`} label={t("sync.setup.passphrase")} value={passphrase}
        onChange={setPassphrase} autoFocus autoComplete="new-password" />
      <PassphraseField id={`${id}-confirm`} label={t("sync.setup.confirm")} value={confirmation}
        onChange={setConfirmation} autoComplete="new-password" />
      <p className="text-muted-foreground text-xs">{t("sync.setup.hint")}</p>
      <p className="text-muted-foreground truncate text-xs" title={step.target.path}>{step.target.path}</p>
      <ErrorText kind={step.error} />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => sync.cancel()}>{t("sync.cancel")}</Button>
        <Button type="submit" disabled={step.busy}>{t("sync.setup.turnOn")}</Button>
      </DialogFooter>
    </form>
  );
}

/** What joining adds and which items differ, before anything changes. */
function ConfirmJoin({ step, sync }: { step: Extract<SyncSetup, { type: "confirm" }>; sync: SyncState }) {
  const { t } = useTranslation();
  const { preview } = step;
  return (
    <form className="flex flex-col gap-3" onSubmit={(event) => {
      event.preventDefault();
      void sync.confirm();
    }}>
      <ul className="flex flex-col gap-1 text-xs">
        <li>{t("sync.setup.added", { count: preview.added.length })}</li>
        <li>{t("sync.setup.conflicts", { count: preview.conflicts.length })}</li>
        <li>{t("sync.setup.settings", { count: preview.settings.length })}</li>
      </ul>
      {preview.added.length > 0 && (
        <ul className="flex max-h-40 flex-col gap-0.5 overflow-y-auto text-xs">
          {preview.added.map((entry) => (
            <li key={`${entry.kind}:${entry.id}`} className="flex min-w-0 gap-2">
              <span className="text-muted-foreground shrink-0">{t(`backup.kinds.${entry.kind as "host"}`)}</span>
              <span className="truncate">{entry.name}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="text-muted-foreground text-xs">{t("sync.setup.joinHint")}</p>
      <ErrorText kind={step.error} />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => sync.cancel()}>{t("sync.cancel")}</Button>
        <Button type="submit" disabled={step.busy}>{t("sync.setup.turnOn")}</Button>
      </DialogFooter>
    </form>
  );
}

/** Turning sync on and typing a passphrase for a locked target; mounted once per Window (`App`). */
export function SyncDialogs() {
  const { t } = useTranslation();
  const sync = useSync((state) => state);
  const { setup } = sync;
  const title = setup.type === "unlock" ? t("sync.unlock.title") : t("sync.setup.title");
  const description = {
    idle: null,
    join: t("sync.setup.joinDescription"),
    create: t("sync.setup.createDescription"),
    confirm: t("sync.setup.confirmDescription"),
    unlock: t("sync.unlock.description"),
  }[setup.type];
  return (
    <Dialog open={setup.type !== "idle"} onOpenChange={(next) => { if (!next) sync.cancel(); }}>
      <DialogContent showCloseButton={false} className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {setup.type === "join" && (
          <OnePassphrase step={setup} sync={sync} action={t("sync.setup.open")} submit={(p) => void sync.join(p)} />
        )}
        {setup.type === "unlock" && (
          <OnePassphrase step={setup} sync={sync} action={t("sync.unlock.submit")} submit={(p) => void sync.unlock(p)} />
        )}
        {setup.type === "create" && <CreatePassphrase step={setup} sync={sync} />}
        {setup.type === "confirm" && <ConfirmJoin step={setup} sync={sync} />}
      </DialogContent>
    </Dialog>
  );
}

/** Palette action `sync.now`, while sync is on; also starts following the status. */
export function SyncPaletteActions() {
  const { t } = useTranslation();
  const on = useSync((state) => state.status !== null && state.status.phase.type !== "off");
  usePaletteActions(useMemo(() => {
    if (!isTauri() || !on) return [];
    return [{ id: "sync.now", title: t("sync.now"), keywords: t("sync.keywords").split(" "), run: () => void syncNow() }];
  }, [t, on]));
  return null;
}
