import type { TFunction } from "i18next";
import { Check, CircleAlert, LoaderCircle, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ConnectErrorPanel } from "@/features/connect/ConnectErrorPanel";
import { showToast } from "@/features/toasts/toastStore";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import { readCommandError, type CommandError } from "@/lib/ipc/connect";
import type { Host } from "@/lib/ipc/hosts";
import type { KeySetupOutcome, LocalSshKey, SshKeyFolder, SshKeyRequest } from "@/lib/ipc/ssh-keys";
import { useLoaded } from "@/lib/use-loaded";
import { copyPublicKey } from "./copy-public-key";
import { NewSshKeyForm } from "./NewSshKeyForm";
import { preferredKey } from "./ssh-key-rules";

/** The "Create a new key" choice: no file name holds a slash. */
const NEW_KEY = "/new";

/** The last run of the setup with `key`. */
type Attempt = { key: LocalSshKey } & (
  | { status: "running" }
  | { status: "finished"; outcome: KeySetupOutcome }
  | { status: "failed"; error: CommandError }
);

/**
 * Key sign-in setup for one saved Host (Host menu): pick an SSH key or create one, then the core adds
 * it to the Host, checks that the server accepts it and only then changes the Host.
 * `setUp` connects first; once the dialog closes, `closed` aborts and its questions must be refused.
 */
export function KeySetupDialogContent({ host, list, create, setUp, onClose }: {
  host: Host;
  list(): Promise<SshKeyFolder>;
  create(request: SshKeyRequest): Promise<LocalSshKey>;
  setUp(keyName: string, closed: AbortSignal): Promise<KeySetupOutcome>;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const [loaded, reload] = useLoaded(list);
  /** Keys made here, so that trying again after a failure uses them instead of making another. */
  const [created, setCreated] = useState<LocalSshKey[]>([]);
  const [picked, setPicked] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const closing = useRef<AbortController | null>(null);
  useEffect(() => () => closing.current?.abort(), []);

  const hostName = privacy.hostName(host);
  const folder = loaded.state === "loaded"
    ? { ...loaded.value, keys: [...loaded.value.keys, ...created.filter((key) => !loaded.value.keys.some(({ name }) => name === key.name))] }
    : null;
  const keys = folder?.keys ?? [];
  const usable = (name: string | null) => keys.find((key) => key.name === name && key.publicKey !== null);
  const selected = picked === NEW_KEY ? undefined : usable(picked) ?? preferredKey(keys);

  const begin = () => {
    closing.current = new AbortController();
    return closing.current.signal;
  };

  const run = async (key: LocalSshKey, closed: AbortSignal) => {
    setAttempt({ key, status: "running" });
    try {
      const outcome = await setUp(key.name, closed);
      if (!closed.aborted) {
        setAttempt({ key, status: "finished", outcome });
        return;
      }
      // Too late to stop: say how it ended.
      showToast((translate) => translate(outcome.host ? "sshKeys.setup.closedAccepted" : `sshKeys.setup.result.${outcome.signIn}`, {
        key: key.name, host: host.name,
      }), outcome.host ? "status" : "error");
    } catch (e) {
      const error = readCommandError(e);
      if (closed.aborted) {
        // Closing refuses the open question, which ends the connect as one of these.
        if (error.kind !== "cancelled" && error.kind !== "hostKeyDeclined") {
          showToast((translate) => translate("sshKeys.setup.closedFailed", {
            host: host.name,
            message: [setupErrorText(translate, error) ?? error.message, hostOutput(error).split("\n")[0]].join(" ").trim(),
          }), "error");
        }
        return;
      }
      if (error.kind === "keyNotFound") {
        setCreated((made) => made.filter(({ name }) => name !== key.name));
        void reload();
      }
      setAttempt(error.kind === "cancelled" ? null : { key, status: "failed", error });
    }
  };

  const createAndRun = async (request: SshKeyRequest) => {
    const closed = begin();
    setCreating(true);
    let key: LocalSshKey;
    try {
      key = await create(request);
    } finally {
      setCreating(false);
    }
    if (closed.aborted) {
      showToast((translate) => translate("sshKeys.created", { name: key.name }));
      return;
    }
    setCreated((made) => [...made, key]);
    setPicked(key.name);
    await run(key, closed);
  };

  const wasCreated = (key: LocalSshKey) => created.some(({ name }) => name === key.name);
  const cancel = (
    <Button type="button" variant="outline" size="sm" onClick={onClose}>{t("sshKeys.cancel")}</Button>
  );

  let body: ReactNode;
  if (attempt?.status === "running" || attempt?.status === "finished") {
    const outcome = attempt.status === "finished" ? attempt.outcome : null;
    const done = outcome?.signIn === "accepted" || outcome?.signIn === "acceptedWithMore";
    body = (
      <>
        <SetupSteps created={wasCreated(attempt.key)} keyName={attempt.key.name} hostName={hostName} outcome={outcome} />
        {outcome && <SetupResult hostName={hostName} hostAddress={host.address} outcome={outcome} />}
        <DialogFooter>
          <Button type="button" variant={done ? "default" : "outline"} size="sm" onClick={onClose}>{t("sshKeys.close")}</Button>
          {outcome && !done && (
            <Button type="button" size="sm" onClick={() => void run(attempt.key, begin())}>{t("sshKeys.setup.tryAgain")}</Button>
          )}
        </DialogFooter>
      </>
    );
  } else if (folder) {
    const failure = attempt && <SetupError error={attempt.error} publicKey={attempt.key.publicKey} hostAddress={host.address} />;
    body = (
      <>
        {keys.length > 0 && (
          <KeyChoice
            keys={keys}
            value={selected?.name ?? NEW_KEY}
            disabled={creating}
            onChange={(name) => {
              setPicked(name);
              setAttempt(null);
            }}
          />
        )}
        {selected ? (
          <form
            className="grid gap-3.5"
            onSubmit={(event) => {
              event.preventDefault();
              void run(selected, begin());
            }}
          >
            {wasCreated(selected) && (
              <p className="text-muted-foreground text-xs">{t("sshKeys.setup.createdKept", { key: selected.name })}</p>
            )}
            {failure}
            <DialogFooter>
              {cancel}
              <Button type="submit" size="sm">{t("sshKeys.setup.submit")}</Button>
            </DialogFooter>
          </form>
        ) : (
          <NewSshKeyForm folder={folder} busy={creating} create={createAndRun}>
            {failure}
            <DialogFooter>
              {cancel}
              <Button type="submit" size="sm" disabled={creating}>{t("sshKeys.setup.createAndSubmit")}</Button>
            </DialogFooter>
          </NewSshKeyForm>
        )}
      </>
    );
  } else {
    body = (
      <>
        {loaded.state === "failed"
          ? <p role="alert" className="text-destructive text-sm wrap-anywhere">{t("sshKeys.loadFailed", { message: privacy.text(loaded.message) })}</p>
          : <p role="status" className="text-muted-foreground text-sm">{t("sshKeys.loading")}</p>}
        <DialogFooter>
          {cancel}
          {loaded.state === "failed" && (
            <Button type="button" size="sm" onClick={() => void reload()}>{t("sshKeys.setup.tryAgain")}</Button>
          )}
        </DialogFooter>
      </>
    );
  }

  return (
    <DialogContent
      showCloseButton={false}
      className="max-h-[calc(100vh-2rem)] max-w-[calc(100%-2rem)] overflow-y-auto p-5 sm:max-w-120"
    >
      <DialogHeader>
        <DialogTitle>{t("sshKeys.setup.title", { host: hostName })}</DialogTitle>
        <DialogDescription>{t("sshKeys.setup.description")}</DialogDescription>
      </DialogHeader>
      {body}
    </DialogContent>
  );
}

/** Which key to set up, and what is known about the one chosen. */
function KeyChoice({ keys, value, disabled, onChange }: {
  keys: readonly LocalSshKey[];
  value: string;
  disabled: boolean;
  onChange(name: string): void;
}) {
  const { t } = useTranslation();
  const { privacyMode } = usePrivacy();
  const key = keys.find(({ name }) => name === value);
  return (
    <div className="grid gap-1.5">
      <Label htmlFor="key-setup-key" className="text-xs">{t("sshKeys.setup.key")}</Label>
      <Select value={value} disabled={disabled} onValueChange={onChange}>
        <SelectTrigger id="key-setup-key" size="sm" className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {keys.map(({ name, algorithm, publicKey }) => (
            <SelectItem key={name} value={name} textValue={name} disabled={publicKey === null}>
              <span className="font-mono">{name}</span>
              <span className="text-muted-foreground text-xs">
                {publicKey === null ? t("sshKeys.publicKeyUnknown") : algorithm}
              </span>
            </SelectItem>
          ))}
          <SelectItem value={NEW_KEY}>{t("sshKeys.setup.newKey")}</SelectItem>
        </SelectContent>
      </Select>
      {key && !privacyMode && (key.comment || key.fingerprint) && (
        <p className="text-muted-foreground text-xs wrap-anywhere">
          {key.comment && <bdi className="block">{key.comment}</bdi>}
          {key.fingerprint && <bdi className="block font-mono">{key.fingerprint}</bdi>}
        </p>
      )}
      {key?.encrypted && <p className="text-muted-foreground text-xs">{t("sshKeys.setup.asksPassphrase")}</p>}
    </div>
  );
}

const stepStyle = {
  running: { Icon: LoaderCircle, color: "text-warning motion-safe:animate-spin" },
  done: { Icon: Check, color: "text-success" },
  unknown: { Icon: TriangleAlert, color: "text-warning" },
  failed: { Icon: CircleAlert, color: "text-destructive" },
};

/** What was done so far, in order. The core reports only the end of its part, so that runs as one step. */
function SetupSteps({ created, keyName, hostName, outcome }: {
  created: boolean;
  keyName: string;
  hostName: string;
  outcome: KeySetupOutcome | null;
}) {
  const { t } = useTranslation();
  const steps: { state: keyof typeof stepStyle; text: string }[] = [];
  if (created) steps.push({ state: "done", text: t("sshKeys.setup.created", { key: keyName }) });
  if (outcome) {
    const checked = { accepted: "done", acceptedWithMore: "done", refused: "failed", unchecked: "unknown" } as const;
    steps.push(
      { state: "done", text: t(`sshKeys.setup.installed.${outcome.installed}`, { key: keyName, host: hostName }) },
      { state: checked[outcome.signIn], text: t(`sshKeys.setup.checked.${outcome.signIn}`) },
    );
  } else {
    steps.push({ state: "running", text: t("sshKeys.setup.running", { key: keyName, host: hostName }) });
  }
  return (
    <div role="status">
      <ol aria-label={t("sshKeys.setup.steps")} className="divide-y divide-[var(--border-subtle)] rounded-lg border">
        {steps.map(({ state, text }) => {
          const { Icon, color } = stepStyle[state];
          return (
            <li key={text} className="flex items-start gap-2 px-3 py-2 text-xs">
              <Icon className={`mt-0.5 size-3.5 shrink-0 ${color}`} aria-hidden />
              <span className="min-w-0 wrap-anywhere">{text}</span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** What the finished setup means for the Host. */
function SetupResult({ hostName, hostAddress, outcome }: { hostName: string; hostAddress: string; outcome: KeySetupOutcome }) {
  const { t } = useTranslation();
  const { signIn, error } = outcome;
  if (signIn === "accepted" || signIn === "acceptedWithMore") {
    return <p role="status" className="text-sm">{t(`sshKeys.setup.result.${signIn}`, { host: hostName })}</p>;
  }
  return (
    <>
      <div role="alert" className="grid gap-1.5 text-sm">
        <p>{t(`sshKeys.setup.result.${signIn}`, { host: hostName })}</p>
        {signIn === "refused" && (
          <>
            <p>{t("sshKeys.setup.causes.title")}</p>
            <ul className="text-muted-foreground list-disc space-y-1 pl-4 text-xs">
              <li>{t("sshKeys.setup.causes.turnedOff")}</li>
              <li>{t("sshKeys.setup.causes.permissions")}</li>
            </ul>
          </>
        )}
      </div>
      {error && <ConnectFailure error={error} hostAddress={hostAddress} />}
    </>
  );
}

function ConnectFailure({ error, hostAddress }: { error: CommandError; hostAddress: string }) {
  return <div className="text-sm [&>*]:m-0"><ConnectErrorPanel error={error} addresses={[hostAddress]} /></div>;
}

const setupErrors = {
  keySetupUnsupported: "unsupported",
  keySetupFailed: "failed",
  keySetupOtherTarget: "otherTarget",
  keySetupLimited: "limited",
  keySetupInterrupted: "interrupted",
  keySetupNotSaved: "notSaved",
  keyNotFound: "notFound",
  keyPublicUnknown: "publicUnknown",
} as const;

/** The words for an error of the setup itself; `null` for a connect error. */
function setupErrorText(t: TFunction, error: CommandError): string | null {
  const name = setupErrors[error.kind as keyof typeof setupErrors];
  return name ? t(`sshKeys.setup.errors.${name}`, { host: String(error.details?.host ?? "") }) : null;
}

/** What the Host printed when adding the key failed there. */
function hostOutput(error: CommandError): string {
  return error.kind === "keySetupFailed" ? String(error.details?.output ?? "").trim() : "";
}

/** Why the setup ended without an answer about the key. */
function SetupError({ error, publicKey, hostAddress }: { error: CommandError; publicKey: string | null; hostAddress: string }) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const shown = (text: string) => privacy.text(text, [hostAddress]);
  const text = setupErrorText(t, error);
  if (text === null) return <ConnectFailure error={error} hostAddress={hostAddress} />;
  const unsupported = error.kind === "keySetupUnsupported";
  return (
    <div role="alert" className="grid gap-2 text-sm">
      <p className={unsupported ? undefined : "text-destructive"}>{shown(text)}</p>
      {unsupported && publicKey && (
        <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={() => void copyPublicKey(publicKey)}>
          {t("sshKeys.copyPublicKey")}
        </Button>
      )}
      {error.kind === "keySetupFailed" && (
        <pre className="bg-muted max-h-40 overflow-auto rounded-md border px-3 py-2 font-mono text-xs break-words whitespace-pre-wrap">
          {shown(hostOutput(error) || error.message)}
        </pre>
      )}
      {(error.kind === "keySetupInterrupted" || error.kind === "keySetupNotSaved") && (
        <p className="text-muted-foreground text-xs wrap-anywhere">{shown(error.message)}</p>
      )}
    </div>
  );
}
