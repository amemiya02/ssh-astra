import { LoaderCircle } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { SegmentedControl } from "@/components/SegmentedControl";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import { readCommandError, type CommandError } from "@/lib/ipc/connect";
import type { SshKeyFolder, SshKeyKind, SshKeyRequest } from "@/lib/ipc/ssh-keys";
import { cn } from "@/lib/utils";
import { freeKeyName, keyNameProblem, keyPassphraseProblem, type KeyNameProblem } from "./ssh-key-rules";

function Field({ label, value, onChange, error, hint, type = "text", autoComplete = "off", autoFocus, mono }: {
  label: string;
  value: string;
  onChange(value: string): void;
  error?: string | null;
  hint?: string;
  type?: "text" | "password";
  autoComplete?: string;
  autoFocus?: boolean;
  mono?: boolean;
}) {
  const id = useId();
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id} className="text-xs">{label}</Label>
      <Input
        id={id}
        type={type}
        className={cn("h-8", mono && "font-mono")}
        value={value}
        autoFocus={autoFocus}
        autoComplete={autoComplete}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        aria-invalid={error ? true : undefined}
        aria-describedby={error || hint ? `${id}-note` : undefined}
        onChange={(event) => onChange(event.target.value)}
      />
      {error
        ? <p id={`${id}-note`} role="alert" className="text-destructive text-xs">{error}</p>
        : hint && <p id={`${id}-note`} className="text-muted-foreground text-xs">{hint}</p>}
    </div>
  );
}

/** The core's own check of the name: the folder may hold files that are no keys. */
function nameRefusal(error: CommandError): KeyNameProblem | "refused" | null {
  if (error.kind === "keyExists") return "taken";
  return error.kind === "keyNameInvalid" ? "refused" : null;
}

/**
 * The fields of a new SSH key; `children` are the form's buttons. `create` gets a request whose name
 * passed the rules, and its rejection is shown here. A passphrase leaves this component's state as
 * soon as it is sent, so trying again asks for it again.
 */
export function NewSshKeyForm({ folder, busy, create, children }: {
  folder: SshKeyFolder;
  /** The key is being created. */
  busy: boolean;
  create(request: SshKeyRequest): Promise<void>;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const id = useId();
  const [kind, setKind] = useState<SshKeyKind>("ed25519");
  /** Null until typed in: the first free name for the type. */
  const [typedName, setTypedName] = useState<string | null>(null);
  const [comment, setComment] = useState(folder.suggestedComment);
  const [protect, setProtect] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [confirmation, setConfirmation] = useState("");
  /** Problems show once the user tried to create the key. */
  const [tried, setTried] = useState(false);
  const [refused, setRefused] = useState<{ name: string; error: CommandError } | null>(null);

  const name = typedName ?? freeKeyName(kind, folder.keys);
  const nameProblem = keyNameProblem(name, folder.keys);
  const passphraseProblem = protect ? keyPassphraseProblem(passphrase, confirmation) : null;
  const refusedName = refused && nameRefusal(refused.error);
  const shownNameProblem = (tried ? nameProblem : null) ?? (refused?.name === name ? refusedName : null);

  const submit = async () => {
    if (busy) return;
    setRefused(null);
    setTried(true);
    if (nameProblem || passphraseProblem) return;
    const request = { name, kind, comment: comment.trim(), passphrase: protect ? passphrase : null };
    setPassphrase("");
    setConfirmation("");
    setTried(false);
    try {
      await create(request);
    } catch (e) {
      setRefused({ name, error: readCommandError(e) });
      setTried(true);
    }
  };

  return (
    <form
      className="grid gap-3.5"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <fieldset disabled={busy} className="grid min-w-0 gap-3.5">
        <Field
          label={t("sshKeys.new.name")}
          mono
          autoFocus
          value={name}
          error={shownNameProblem && t(`sshKeys.new.nameProblems.${shownNameProblem}`)}
          onChange={setTypedName}
        />
        <div className="grid justify-items-start gap-1.5">
          <span className="text-xs font-medium">{t("sshKeys.new.kind")}</span>
          <SegmentedControl
            label={t("sshKeys.new.kind")}
            value={kind}
            options={[
              { value: "ed25519", label: t("sshKeys.new.kinds.ed25519") },
              { value: "rsa4096", label: t("sshKeys.new.kinds.rsa4096") },
            ]}
            onChange={(next) => setKind(next)}
          />
          <p className="text-muted-foreground text-xs">{t(`sshKeys.new.kindHints.${kind}`)}</p>
        </div>
        <Field label={t("sshKeys.new.comment")} hint={t("sshKeys.new.commentHint")} value={comment} onChange={setComment} />
        <div className="flex items-start gap-2">
          <Checkbox
            id={`${id}-protect`}
            checked={protect}
            aria-describedby={protect ? undefined : `${id}-no-passphrase`}
            onCheckedChange={(checked) => {
              setProtect(checked === true);
              setPassphrase("");
              setConfirmation("");
            }}
          />
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-protect`} className="text-xs">{t("sshKeys.new.protect")}</Label>
            {!protect && (
              <p id={`${id}-no-passphrase`} className="text-muted-foreground text-xs">{t("sshKeys.new.noPassphrase")}</p>
            )}
          </div>
        </div>
        {protect && (
          <>
            <Field
              label={t("sshKeys.new.passphrase")}
              type="password"
              autoComplete="new-password"
              autoFocus
              value={passphrase}
              error={tried && passphraseProblem === "passphraseEmpty" ? t("sshKeys.new.passphraseEmpty") : null}
              hint={t("sshKeys.new.passphraseHint")}
              onChange={setPassphrase}
            />
            <Field
              label={t("sshKeys.new.confirm")}
              type="password"
              autoComplete="new-password"
              value={confirmation}
              error={tried && passphraseProblem === "passphraseMismatch" ? t("sshKeys.new.passphraseMismatch") : null}
              onChange={setConfirmation}
            />
          </>
        )}
      </fieldset>
      {busy && (
        <p role="status" className="text-muted-foreground flex items-center gap-2 text-xs">
          <LoaderCircle className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden />
          {t(`sshKeys.new.creating.${kind}`)}
        </p>
      )}
      {refused && !refusedName && (
        <p role="alert" className="text-destructive text-xs wrap-anywhere">
          {t("sshKeys.new.failed", { message: privacy.text(refused.error.message) })}
        </p>
      )}
      {children}
    </form>
  );
}
