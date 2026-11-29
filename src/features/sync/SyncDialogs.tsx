import { isTauri } from "@tauri-apps/api/core";
import { TriangleAlert } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { usePaletteActions } from "@/features/palette/palette-actions";
import { syncNow } from "@/lib/ipc/sync";
import type { SyncTargetConfig } from "@/lib/ipc/sync";
import {
  defaultGitBranch, sendsPasswordInClear, syncFailureKey, targetLabel, useSync, type SyncSetup, type SyncState,
} from "./sync-store";

function ErrorText({ kind, target }: { kind: string | null; target?: SyncTargetConfig["kind"] }) {
  const { t } = useTranslation();
  if (!kind) return null;
  return <p role="alert" className="text-destructive text-xs">{t(syncFailureKey(kind, target))}</p>;
}

function PassphraseField({ id, label, value, onChange, autoFocus, autoComplete, type = "password" }: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoFocus?: boolean;
  autoComplete: string;
  type?: "password" | "text" | "url";
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} type={type} autoComplete={autoComplete} autoFocus={autoFocus} value={value}
        spellCheck={type === "password" ? undefined : false}
        onChange={(event) => onChange(event.target.value)} />
    </div>
  );
}

/** Where the sync file goes: a folder (picked next), a WebDAV address or a git repository. */
function ChooseTarget({ sync }: { sync: SyncState }) {
  const { t } = useTranslation();
  const noGit = sync.git === false;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2">
        <Button variant="outline" className="justify-start" autoFocus onClick={() => void sync.chooseFolder()}>
          {t("sync.setup.folder")}
        </Button>
        <p className="text-muted-foreground text-xs">{t("sync.setup.folderHint")}</p>
        <Button variant="outline" className="justify-start" onClick={() => sync.chooseWebDav()}>
          {t("sync.setup.webdav")}
        </Button>
        <p className="text-muted-foreground text-xs">{t("sync.setup.webdavHint")}</p>
        <Button variant="outline" className="justify-start" disabled={sync.git !== true}
          aria-describedby={noGit ? "sync-git-missing" : undefined} onClick={() => sync.chooseGit()}>
          {t("sync.setup.git")}
        </Button>
        <p id={noGit ? "sync-git-missing" : undefined} className="text-muted-foreground text-xs">
          {noGit ? t("sync.setup.gitMissing") : t("sync.setup.gitHint")}
        </p>
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => sync.cancel()}>{t("sync.cancel")}</Button>
      </DialogFooter>
    </div>
  );
}

/** A WebDAV collection's address and sign-in; the password goes to the keychain once sync turns on. */
function WebDavTarget({ step, sync }: { step: Extract<SyncSetup, { type: "webdav" }>; sync: SyncState }) {
  const { t } = useTranslation();
  const id = useId();
  const [url, setUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  return (
    <form className="flex flex-col gap-3" onSubmit={(event) => {
      event.preventDefault();
      void sync.openWebDav(url, username, password);
    }}>
      <PassphraseField id={`${id}-url`} type="url" label={t("sync.webdav.url")} value={url} onChange={setUrl}
        autoFocus autoComplete="url" />
      {sendsPasswordInClear(url) && (
        <p className="text-muted-foreground flex items-start gap-1.5 text-xs">
          <TriangleAlert className="text-warning mt-px size-3.5 shrink-0" aria-hidden />
          {t("sync.webdav.insecure")}
        </p>
      )}
      <PassphraseField id={`${id}-user`} type="text" label={t("sync.webdav.username")} value={username}
        onChange={setUsername} autoComplete="username" />
      <PassphraseField id={`${id}-password`} label={t("sync.webdav.password")} value={password}
        onChange={setPassword} autoComplete="current-password" />
      <p className="text-muted-foreground text-xs">{t("sync.webdav.hint")}</p>
      <ErrorText kind={step.error} />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => sync.cancel()}>{t("sync.cancel")}</Button>
        <Button type="submit" disabled={step.busy || !url.trim()}>{t("sync.setup.open")}</Button>
      </DialogFooter>
    </form>
  );
}

/** A git repository's URL and branch; it signs in with this computer's own git setup. */
function GitTarget({ step, sync }: { step: Extract<SyncSetup, { type: "git" }>; sync: SyncState }) {
  const { t } = useTranslation();
  const id = useId();
  const [url, setUrl] = useState("");
  const [branch, setBranch] = useState("");
  return (
    <form className="flex flex-col gap-3" onSubmit={(event) => {
      event.preventDefault();
      void sync.openGit(url, branch);
    }}>
      <PassphraseField id={`${id}-url`} type="text" label={t("sync.git.url")} value={url} onChange={setUrl}
        autoFocus autoComplete="off" />
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-branch`}>{t("sync.git.branch")}</Label>
        <Input id={`${id}-branch`} autoComplete="off" spellCheck={false} placeholder={defaultGitBranch} value={branch}
          onChange={(event) => setBranch(event.target.value)} />
      </div>
      <p className="text-muted-foreground text-xs">{t("sync.git.hint")}</p>
      <ErrorText kind={step.error} target="git" />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => sync.cancel()}>{t("sync.cancel")}</Button>
        <Button type="submit" disabled={step.busy || !url.trim()}>{t("sync.setup.open")}</Button>
      </DialogFooter>
    </form>
  );
}

/** The WebDAV target's password, after the target refused the saved one. */
function TargetPassword({ step, sync }: { step: Extract<SyncSetup, { type: "password" }>; sync: SyncState }) {
  const { t } = useTranslation();
  const id = useId();
  const [password, setPassword] = useState("");
  return (
    <form className="flex flex-col gap-3" onSubmit={(event) => {
      event.preventDefault();
      if (password) void sync.setPassword(password);
    }}>
      <PassphraseField id={id} label={t("sync.webdav.password")} value={password} onChange={setPassword}
        autoFocus autoComplete="current-password" />
      <ErrorText kind={step.error} />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => sync.cancel()}>{t("sync.cancel")}</Button>
        <Button type="submit" disabled={step.busy || !password}>{t("sync.unlock.submit")}</Button>
      </DialogFooter>
    </form>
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
      {step.type === "join" && (
        <p className="text-muted-foreground truncate text-xs" title={targetLabel(step.target)}>{targetLabel(step.target)}</p>
      )}
      <ErrorText kind={step.error} target={step.type === "join" ? step.target.kind : sync.status?.target?.kind} />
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
      <p className="text-muted-foreground truncate text-xs" title={targetLabel(step.target)}>{targetLabel(step.target)}</p>
      <ErrorText kind={step.error} target={step.target.kind} />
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
      <ErrorText kind={step.error} target={step.target.kind} />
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
  const title = setup.type === "unlock" ? t("sync.unlock.title")
    : setup.type === "password" ? t("sync.password.title")
      : t("sync.setup.title");
  const description = {
    idle: null,
    choose: t("sync.setup.chooseDescription"),
    webdav: t("sync.webdav.description"),
    git: t("sync.git.description"),
    password: t("sync.password.description"),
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
        {setup.type === "choose" && <ChooseTarget sync={sync} />}
        {setup.type === "webdav" && <WebDavTarget step={setup} sync={sync} />}
        {setup.type === "git" && <GitTarget step={setup} sync={sync} />}
        {setup.type === "password" && <TargetPassword step={setup} sync={sync} />}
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
