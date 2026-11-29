import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { CommandError } from "@/lib/ipc/connect";
import type { FileEntry, PermissionChange } from "@/lib/ipc/files";
import type { FileBrowserStore } from "./fileBrowsers";
import type { MoveFailure } from "./fileBrowserStore";
import { ElevatedNote } from "./elevated";
import { FilePropertiesDialog } from "./FilePropertiesDialog";
import { useElevatedHost } from "./elevated-host";
import { operationErrorText } from "./fileErrors";
import { compressFormats, compressTools, extractTarget, missingTool, type CompressFormat } from "./archive-formats";
import { nameProblem, octalMode, parseOctalMode } from "./fileList";
import { cn } from "@/lib/utils";

/** A file operation waiting for the user in a dialog. Names are entries of the directory shown. */
export type FileOperation =
  | { kind: "newFile" }
  | { kind: "newFolder" }
  | { kind: "compress"; directory: string; names: string[] }
  | { kind: "extract"; directory: string; archive: string }
  | { kind: "delete"; names: string[] }
  | { kind: "symlink"; target: string; name: string }
  | { kind: "permissions"; entry: FileEntry; directory: string }
  | { kind: "properties"; entry: FileEntry; directory: string };

/** The dialog for `operation`, run on `store`; closes itself once the operation succeeds. */
export function FileOperationDialog({
  store,
  operation,
  remote,
  onClose,
}: {
  store: FileBrowserStore;
  operation: FileOperation;
  remote: boolean;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const entries = useStore(store, (s) => s.entries);
  const path = useStore(store, (s) => s.path);
  const names = entries.map((e) => e.name);
  switch (operation.kind) {
    case "newFile":
    case "newFolder": {
      const folder = operation.kind === "newFolder";
      return (
        <NameDialog
          title={t(folder ? "files.newFolder" : "files.newFile")}
          existing={names}
          onSubmit={(name) => folder ? store.getState().createFolder(name) : store.getState().createFile(name)}
          onClose={onClose}
        />
      );
    }
    case "compress":
      return (
        <CompressDialog
          store={store}
          existing={path === operation.directory ? names : []}
          onSubmit={(name) => store.getState().compress(operation.directory, operation.names, name)}
          onClose={onClose}
        />
      );
    case "extract":
      return (
        <ExtractDialog
          archive={operation.archive}
          onSubmit={() => store.getState().extractArchive(operation.directory, operation.archive)}
          onClose={onClose}
        />
      );
    case "symlink":
      return (
        <SymlinkDialog
          target={operation.target}
          name={operation.name}
          existing={names}
          onSubmit={(target, name) => store.getState().createSymlink(target, name)}
          onClose={onClose}
        />
      );
    case "delete":
      return <DeleteDialog store={store} names={operation.names} onClose={onClose} />;
    case "properties":
      return <FilePropertiesDialog store={store} entry={operation.entry} directory={operation.directory} onClose={onClose} />;
    case "permissions":
      return (
        <PermissionsDialog
          entry={operation.entry}
          remote={remote}
          onApply={(change) => store.getState().setPermissions(operation.directory, operation.entry.name, change)}
          onClose={onClose}
        />
      );
  }
}

/** Runs `run` once at a time, keeping the dialog open with the reason when it fails. */
function useOperation(onClose: () => void) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<CommandError | null>(null);
  const run = async (operation: () => Promise<CommandError | null>) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    const result = await operation();
    setBusy(false);
    if (result === null) onClose();
    else setFailure(result);
  };
  return { busy, failure, run };
}

function Failure({ error }: { error: CommandError | null }) {
  const { t } = useTranslation();
  if (!error) return null;
  return (
    <p role="alert" className="text-destructive text-xs">
      {operationErrorText(t, error)}
    </p>
  );
}

function OperationDialog({
  title,
  description,
  onClose,
  children,
  marksElevation = false,
}: {
  title: string;
  description?: string;
  onClose(): void;
  children: ReactNode;
  /** A confirmation that says when it runs as root (Elevated file access). */
  marksElevation?: boolean;
}) {
  const elevatedHost = useElevatedHost();
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false} className="max-w-[calc(100%-2rem)] gap-3 p-5 sm:max-w-100">
        <DialogHeader>
          <DialogTitle className="break-all">{title}</DialogTitle>
          {/* Radix wants a description; an empty one keeps screen readers quiet. */}
          <DialogDescription className={description ? undefined : "sr-only"}>{description ?? title}</DialogDescription>
        </DialogHeader>
        {marksElevation && <ElevatedNote host={elevatedHost} />}
        {children}
      </DialogContent>
    </Dialog>
  );
}

/** Asks before an elevated File panel moves entries (by drag, or cut and paste) as root. */
export function MoveQuestionDialog({ store }: { store: FileBrowserStore }) {
  const { t } = useTranslation();
  const question = useStore(store, (s) => s.moveQuestion);
  if (!question) return null;
  const answer = (confirm: boolean) => store.getState().answerMoveQuestion(confirm);
  const { names, destination } = question;
  return (
    <OperationDialog
      title={names.length === 1 ? t("files.elevated.moveOne", { name: names[0] }) : t("files.elevated.moveMany", { count: names.length })}
      description={t("files.elevated.moveTo", { path: destination })}
      onClose={() => answer(false)}
      marksElevation
    >
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" autoFocus onClick={() => answer(false)}>
          {t("files.cancel")}
        </Button>
        <Button type="button" size="sm" onClick={() => answer(true)}>
          {t("files.elevated.move")}
        </Button>
      </DialogFooter>
    </OperationDialog>
  );
}

/** Reports every entry that could not be moved (or copied, `copy`). Other entries may have succeeded. */
export function MoveFailureDialog({ failures, copy = false, onClose }: { failures: readonly MoveFailure[]; copy?: boolean; onClose(): void }) {
  const { t } = useTranslation();
  return (
    <OperationDialog title={t(copy ? "files.copyOnHost.failures" : "files.move.failures")} onClose={onClose}>
      <ul className="text-destructive max-h-56 space-y-2 overflow-auto text-xs break-all">
        {failures.map(({ name, error }) => (
          <li key={name}>
            <span className="font-medium">{name}</span>
            <p>{operationErrorText(t, error)}</p>
          </li>
        ))}
      </ul>
      <DialogFooter>
        <Button type="button" size="sm" onClick={onClose}>{t("files.move.close")}</Button>
      </DialogFooter>
    </OperationDialog>
  );
}

/** Asks for the name of a new entry. */
function NameDialog({
  title,
  description,
  label,
  confirmLabel,
  suffix,
  existing,
  extra,
  blocked = false,
  onSubmit,
  onClose,
}: {
  title: string;
  description?: string;
  label?: string;
  confirmLabel?: string;
  suffix?: string;
  existing: readonly string[];
  /** Shown under the name field. */
  extra?: ReactNode;
  /** Keeps the confirm button disabled whatever the name. */
  blocked?: boolean;
  onSubmit(name: string): Promise<CommandError | null>;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const { busy, failure, run } = useOperation(onClose);
  const output = suffix && !name.endsWith(suffix) ? name + suffix : name;
  const problem = name === suffix ? "empty" : nameProblem(name, []) ?? nameProblem(output, existing);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (problem === null && !blocked) void run(() => onSubmit(output));
  };

  return (
    <OperationDialog title={title} description={description} onClose={() => { if (!busy) onClose(); }}>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <Input
          aria-label={label ?? t("files.name")}
          value={name}
          autoFocus
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          aria-invalid={problem !== null && problem !== "empty"}
          onChange={(event) => setName(event.target.value)}
        />
        {problem !== null && problem !== "empty" && (
          <p className="text-destructive text-xs">{t(`files.nameProblem.${problem}`, { name: problem === "taken" ? output : name })}</p>
        )}
        {extra}
        <Failure error={failure} />
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onClose}>
            {t("files.cancel")}
          </Button>
          <Button type="submit" size="sm" disabled={problem !== null || busy || blocked}>
            {confirmLabel ?? t("files.create")}
          </Button>
        </DialogFooter>
      </form>
    </OperationDialog>
  );
}

/** Asks for a new symlink's target (stored as typed) and name, both filled in to start with. */
function SymlinkDialog({
  target: initialTarget, name: initialName, existing, onSubmit, onClose,
}: {
  target: string;
  name: string;
  existing: readonly string[];
  onSubmit(target: string, name: string): Promise<CommandError | null>;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const [target, setTarget] = useState(initialTarget);
  const [name, setName] = useState(initialName);
  const { busy, failure, run } = useOperation(onClose);
  const problem = nameProblem(name, existing);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (problem === null && target !== "") void run(() => onSubmit(target, name));
  };
  const field = { spellCheck: false, autoCapitalize: "off", autoCorrect: "off" } as const;
  return (
    <OperationDialog title={t("files.symlink.title")} description={t("files.symlink.description")} onClose={() => { if (!busy) onClose(); }}>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <label className="flex flex-col gap-1 text-xs">
          {t("files.symlink.name")}
          <Input value={name} autoFocus {...field} aria-invalid={problem !== null && problem !== "empty"}
            onChange={(event) => setName(event.target.value)} />
        </label>
        {problem !== null && problem !== "empty" && (
          <p className="text-destructive text-xs">{t(`files.nameProblem.${problem}`, { name })}</p>
        )}
        <label className="flex flex-col gap-1 text-xs">
          {t("files.symlink.target")}
          <Input value={target} className="font-mono" {...field} onChange={(event) => setTarget(event.target.value)} />
        </label>
        <Failure error={failure} />
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onClose}>
            {t("files.cancel")}
          </Button>
          <Button type="submit" size="sm" disabled={problem !== null || target === "" || busy}>
            {t("files.create")}
          </Button>
        </DialogFooter>
      </form>
    </OperationDialog>
  );
}

/** Names a new archive and picks its format; a format whose program the Host lacks is disabled with the reason. */
function CompressDialog({ store, existing, onSubmit, onClose }: {
  store: FileBrowserStore;
  existing: readonly string[];
  onSubmit(name: string): Promise<CommandError | null>;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const tools = useStore(store, (s) => s.archiveTools);
  const missing = (format: CompressFormat) => missingTool(compressTools(format), tools);
  const [chosen, setFormat] = useState<CompressFormat | null>(null);
  const format = chosen ?? compressFormats.find((choice) => missing(choice) === null) ?? compressFormats[0];
  const unavailable = compressFormats.filter((choice) => missing(choice) !== null);
  return (
    <NameDialog
      title={t("files.archive.compressTitle")}
      description={t("files.archive.compressDescription")}
      label={t("files.archive.name")}
      confirmLabel={t("files.archive.compress")}
      suffix={`.${format}`}
      existing={existing}
      blocked={missing(format) !== null}
      extra={(
        <div className="flex flex-col gap-1.5 text-xs">
          <div className="flex items-center gap-1" role="radiogroup" aria-label={t("files.archive.format")}>
            {compressFormats.map((choice) => (
              <Button key={choice} type="button" variant="outline" size="sm" role="radio" aria-checked={format === choice}
                disabled={missing(choice) !== null}
                className={cn("h-7 px-2.5 font-mono text-xs", format === choice ? "bg-accent text-foreground" : "text-muted-foreground")}
                onClick={() => setFormat(choice)}>
                .{choice}
              </Button>
            ))}
          </div>
          {unavailable.map((choice) => (
            <p key={choice} className="text-muted-foreground">
              <span className="font-mono">.{choice}</span>: {t("files.archive.needsTool", { tool: missing(choice) })}
            </p>
          ))}
        </div>
      )}
      onSubmit={onSubmit}
      onClose={onClose}
    />
  );
}

function ExtractDialog({
  archive, onSubmit, onClose,
}: { archive: string; onSubmit(): Promise<CommandError | null>; onClose(): void }) {
  const { t } = useTranslation();
  const { busy, failure, run } = useOperation(onClose);
  const target = extractTarget(archive);
  return (
    <OperationDialog
      title={t("files.archive.extractTitle", { name: archive })}
      description={target?.kind === "file"
        ? t("files.archive.extractFileDescription", { file: target.name })
        : t("files.archive.extractDescription", { folder: target?.name ?? "" })}
      onClose={() => { if (!busy) onClose(); }}
    >
      <Failure error={failure} />
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onClose}>
          {t("files.cancel")}
        </Button>
        <Button type="button" size="sm" disabled={busy} onClick={() => void run(onSubmit)}>
          {t("files.archive.extract")}
        </Button>
      </DialogFooter>
    </OperationDialog>
  );
}

/** Confirms a delete, saying how many entries (folders' contents included) will go. */
function DeleteDialog({ store, names, onClose }: { store: FileBrowserStore; names: string[]; onClose(): void }) {
  const { t } = useTranslation();
  const [count, setCount] = useState<number | null>(null);
  const [countFailure, setCountFailure] = useState<CommandError | null>(null);
  const { busy, failure, run } = useOperation(onClose);

  useEffect(() => {
    let live = true;
    void store
      .getState()
      .countForDelete(names)
      .then((result) => {
        if (!live) return;
        if ("count" in result) setCount(result.count);
        else setCountFailure(result.error);
      });
    return () => {
      live = false;
    };
  }, [store, names]);

  const title =
    names.length === 1 ? t("files.delete.titleOne", { name: names[0] }) : t("files.delete.titleMany", { count: names.length });
  return (
    <OperationDialog
      title={title}
      description={count === null ? t("files.delete.counting") : t("files.delete.count", { count })}
      onClose={onClose}
      marksElevation
    >
      <Failure error={failure ?? countFailure} />
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          {t("files.cancel")}
        </Button>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          autoFocus
          disabled={count === null || busy}
          onClick={() => void run(() => store.getState().remove(names))}
        >
          {t("files.delete.confirm")}
        </Button>
      </DialogFooter>
    </OperationDialog>
  );
}

const classes = [
  { key: "owner", shift: 6 },
  { key: "group", shift: 3 },
  { key: "others", shift: 0 },
] as const;
const rights = [
  { key: "read", bit: 4 },
  { key: "write", bit: 2 },
  { key: "execute", bit: 1 },
] as const;

/** A blank value leaves the ID alone. All-ones is reserved as a no-change ID on POSIX. */
function parseOwnershipId(input: string, current: number | null | undefined): number | undefined | null {
  const text = input.trim();
  if (!text) return undefined;
  const id = Number(text);
  if (!/^\d+$/.test(text) || id >= 0xffffffff) return null;
  return id === current ? undefined : id;
}

/** Edits ownership and permission bits. Checkboxes and octal input stay in step. */
export function PermissionsDialog({
  entry,
  remote = true,
  onApply,
  onClose,
}: {
  entry: FileEntry;
  remote?: boolean;
  onApply(change: PermissionChange): Promise<CommandError | null>;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const initialMode = entry.permissions ?? 0o644;
  const [mode, setMode] = useState(initialMode);
  const [octal, setOctal] = useState(octalMode(initialMode));
  const [owner, setOwner] = useState(entry.uid?.toString() ?? "");
  const [group, setGroup] = useState(entry.gid?.toString() ?? "");
  const [recursive, setRecursive] = useState(false);
  const [directoriesOnly, setDirectoriesOnly] = useState(false);
  const { busy, failure, run } = useOperation(onClose);
  const validMode = parseOctalMode(octal) !== null;
  const uid = remote ? parseOwnershipId(owner, entry.uid) : undefined;
  const gid = remote ? parseOwnershipId(group, entry.gid) : undefined;
  const canRecurse = remote && entry.kind === "dir";
  const scope = !recursive ? "entry" : directoriesOnly ? "directoriesOnly" : "recursive";
  const applyMode = scope === "directoriesOnly" ? (mode & 0o111) !== 0 : recursive || mode !== initialMode;
  const valid = validMode && uid !== null && gid !== null;
  const hasChange = applyMode || uid !== undefined || gid !== undefined;

  const toggle = (bit: number, on: boolean) => {
    const next = on ? mode | bit : mode & ~bit;
    setMode(next);
    setOctal(octalMode(next));
  };

  return (
    <OperationDialog
      title={t("files.permissions.title", { name: entry.name })}
      description={remote ? t("files.permissions.ownershipHelp") : undefined}
      onClose={onClose}
      marksElevation
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (valid && hasChange) void run(() => onApply({
            scope,
            ...(applyMode ? { mode } : {}),
            ...(uid !== undefined ? { uid } : {}),
            ...(gid !== undefined ? { gid } : {}),
          }));
        }}
      >
        {remote && (
          <div className="grid grid-cols-2 gap-2">
            <OwnershipField label={t("files.permissions.uid")} value={owner} invalid={uid === null} onChange={setOwner} />
            <OwnershipField label={t("files.permissions.gid")} value={group} invalid={gid === null} onChange={setGroup} />
            {(uid === null || gid === null) && (
              <p className="text-destructive col-span-2 text-xs">{t("files.permissions.invalidId")}</p>
            )}
          </div>
        )}
        <div role="group" className="grid grid-cols-[1fr_repeat(3,4rem)] items-center gap-y-2 text-sm">
          <span />
          {rights.map((right) => (
            <span key={right.key} className="text-muted-foreground text-center text-xs">
              {t(`files.permissions.${right.key}`)}
            </span>
          ))}
          {classes.map((who) => (
            <PermissionRow key={who.key} who={who} mode={mode} onToggle={toggle} />
          ))}
        </div>
        <label className="flex items-center gap-2 text-sm">
          <span className="text-muted-foreground">{t("files.permissions.octal")}</span>
          <Input
            aria-label={t("files.permissions.octal")}
            value={octal}
            className="h-8 w-20 font-mono"
            inputMode="numeric"
            aria-invalid={!validMode}
            onChange={(event) => {
              setOctal(event.target.value);
              const parsed = parseOctalMode(event.target.value);
              if (parsed !== null) setMode(parsed);
            }}
          />
        </label>
        {canRecurse && (
          <div className="space-y-2 text-sm">
            <label className="flex items-center gap-2">
              <Checkbox aria-label={t("files.permissions.recursive")} checked={recursive} onCheckedChange={(checked) => setRecursive(checked === true)} />
              {t("files.permissions.recursive")}
            </label>
            {recursive && (
              <label className="flex items-center gap-2 pl-5">
                <Checkbox aria-label={t("files.permissions.directoriesOnly")} checked={directoriesOnly} onCheckedChange={(checked) => setDirectoriesOnly(checked === true)} />
                {t("files.permissions.directoriesOnly")}
              </label>
            )}
          </div>
        )}
        <Failure error={failure} />
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            {t("files.cancel")}
          </Button>
          <Button type="submit" size="sm" disabled={!valid || !hasChange || busy}>
            {t("files.permissions.apply")}
          </Button>
        </DialogFooter>
      </form>
    </OperationDialog>
  );
}

function OwnershipField({ label, value, invalid, onChange }: {
  label: string;
  value: string;
  invalid: boolean;
  onChange(value: string): void;
}) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <Input
        aria-label={label}
        aria-invalid={invalid}
        value={value}
        className="h-8 font-mono"
        inputMode="numeric"
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

function PermissionRow({
  who,
  mode,
  onToggle,
}: {
  who: (typeof classes)[number];
  mode: number;
  onToggle(bit: number, on: boolean): void;
}) {
  const { t } = useTranslation();
  const whoLabel = t(`files.permissions.${who.key}`);
  return (
    <>
      <span>{whoLabel}</span>
      {rights.map((right) => {
        const bit = right.bit << who.shift;
        return (
          <span key={right.key} className="flex justify-center">
            <Checkbox
              aria-label={`${whoLabel} ${t(`files.permissions.${right.key}`).toLowerCase()}`}
              checked={(mode & bit) !== 0}
              onCheckedChange={(checked) => onToggle(bit, checked === true)}
            />
          </span>
        );
      })}
    </>
  );
}
