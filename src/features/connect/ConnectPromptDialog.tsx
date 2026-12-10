import { useState } from "react";
import { useTranslation } from "react-i18next";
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
import { Label } from "@/components/ui/label";
import { LinkedText } from "@/components/LinkedText";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import { refusal, type ConnectPrompt, type PromptAnswer } from "@/lib/ipc/connect";

interface Props {
  prompt: ConnectPrompt;
  /** False while the asking tab is hidden; the question stays pending. */
  open: boolean;
  onAnswer: (answer: PromptAnswer) => void;
  hideCredentialSaving?: boolean;
}

/**
 * A question asked while connecting: trust a new host key, type a password or
 * key passphrase, or answer the server's keyboard-interactive questions.
 * Escape refuses.
 */
export function ConnectPromptDialog({ prompt, open, onAnswer, hideCredentialSaving }: Props) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onAnswer(refusal(prompt));
      }}
    >
      <DialogContent showCloseButton={false} className="max-w-[calc(100%-2rem)] gap-3.5 p-5 sm:max-w-130">
        <Question key={prompt.id} prompt={prompt} onAnswer={onAnswer} hideCredentialSaving={hideCredentialSaving} />
      </DialogContent>
    </Dialog>
  );
}

function Question({ prompt, onAnswer, hideCredentialSaving }: Omit<Props, "open">) {
  switch (prompt.type) {
    case "hostKey":
      return <HostKeyQuestion prompt={prompt} onAnswer={onAnswer} />;
    case "password":
      return <PasswordQuestion prompt={prompt} onAnswer={onAnswer} hideCredentialSaving={hideCredentialSaving} />;
    case "passphrase":
      return <PassphraseQuestion prompt={prompt} onAnswer={onAnswer} hideCredentialSaving={hideCredentialSaving} />;
    case "keyboardInteractive":
      return <KeyboardInteractiveQuestion prompt={prompt} onAnswer={onAnswer} />;
    case "sudoPassword":
      return <SudoPasswordQuestion prompt={prompt} onAnswer={onAnswer} />;
  }
}

/** Shared form body for single-secret prompts (password, key passphrase, and sudo). */
function SecretPromptForm({
  inputId,
  title,
  description,
  descriptionClassName,
  label,
  retry,
  retryText,
  extraDescribedBy,
  footerNote,
  canSave,
  hideCredentialSaving,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  inputId: string;
  title: string;
  description: string;
  descriptionClassName?: string;
  label: string;
  retry: boolean;
  retryText: string;
  extraDescribedBy?: string;
  footerNote?: string;
  canSave?: boolean;
  hideCredentialSaving?: boolean;
  submitLabel?: string;
  onSubmit: (secret: string, save: boolean) => void;
  onCancel: () => void;
}) {
  const [secret, setSecret] = useState("");
  const [save, setSave] = useState(false);
  const describedBy = [retry ? `${inputId}-retry` : "", extraDescribedBy ?? ""].filter(Boolean).join(" ") || undefined;
  return (
    <form
      className="grid gap-3.5"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(secret, !hideCredentialSaving && Boolean(canSave) && save);
      }}
    >
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className={descriptionClassName}>{description}</DialogDescription>
      </DialogHeader>
      <div className="grid gap-1.5">
        <Label htmlFor={inputId} className="text-xs">{label}</Label>
        <Input
          id={inputId}
          type="password"
          autoFocus
          autoComplete="off"
          className="h-8"
          aria-invalid={retry || undefined}
          aria-describedby={describedBy}
          value={secret}
          onChange={(event) => setSecret(event.target.value)}
        />
        {retry && (
          <p id={`${inputId}-retry`} role="alert" className="text-destructive text-xs">{retryText}</p>
        )}
      </div>
      {footerNote && extraDescribedBy && (
        <p id={extraDescribedBy} className="text-muted-foreground text-xs">{footerNote}</p>
      )}
      {canSave !== undefined && !hideCredentialSaving && (
        <SaveField id={`${inputId}-save`} canSave={canSave} checked={save} onChange={setSave} />
      )}
      <FormFooter onCancel={onCancel} submitLabel={submitLabel} />
    </form>
  );
}

/** The password `sudo` asks for to start Elevated file access. It is never saved, so no checkbox. */
function SudoPasswordQuestion({
  prompt,
  onAnswer,
}: {
  prompt: Extract<ConnectPrompt, { type: "sudoPassword" }>;
  onAnswer: Props["onAnswer"];
}) {
  const { t } = useTranslation();
  const host = usePrivacy().address(prompt.host);
  const inputId = `prompt-${prompt.id}-sudo`;
  return (
    <SecretPromptForm
      inputId={inputId}
      title={t("connect.sudo.title", { host })}
      description={t("connect.sudo.description", { user: prompt.user, host })}
      label={t("connect.sudo.label", { account: prompt.askedFor })}
      retry={prompt.retry}
      retryText={t("connect.sudo.retry")}
      extraDescribedBy={`${inputId}-never-saved`}
      footerNote={t("connect.sudo.neverSaved")}
      submitLabel={t("connect.sudo.submit")}
      onSubmit={(password) => onAnswer({ type: "password", password })}
      onCancel={() => onAnswer({ type: "password", password: null })}
    />
  );
}

/**
 * "Save in the system keychain" for a password or passphrase, or why it is
 * not offered (no keychain, e.g. Linux without a Secret Service).
 */
function SaveField({
  id,
  canSave,
  checked,
  onChange,
}: {
  id: string;
  canSave: boolean;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const { t } = useTranslation();
  if (!canSave) {
    return <p className="text-muted-foreground text-xs">{t("connect.save.unavailable")}</p>;
  }
  return (
    <div className="flex items-center gap-2">
      <Checkbox id={id} checked={checked} onCheckedChange={(next) => onChange(next === true)} />
      <Label htmlFor={id} className="text-xs font-normal">
        {t("connect.save.label")}
      </Label>
    </div>
  );
}

/** Cancel + submit for the form-shaped questions. */
function FormFooter({ onCancel, submitLabel }: { onCancel: () => void; submitLabel?: string }) {
  const { t } = useTranslation();
  return (
    <DialogFooter>
      <Button type="button" variant="outline" size="sm" onClick={onCancel}>
        {t("connect.cancel")}
      </Button>
      <Button type="submit" size="sm">
        {submitLabel ?? t("connect.password.submit")}
      </Button>
    </DialogFooter>
  );
}

function PassphraseQuestion({
  prompt,
  onAnswer,
  hideCredentialSaving,
}: {
  prompt: Extract<ConnectPrompt, { type: "passphrase" }>;
  onAnswer: Props["onAnswer"];
  hideCredentialSaving: Props["hideCredentialSaving"];
}) {
  const { t } = useTranslation();
  return (
    <SecretPromptForm
      inputId={`prompt-${prompt.id}-passphrase`}
      title={t("connect.passphrase.title")}
      description={prompt.keyPath}
      descriptionClassName="font-mono break-all"
      label={t("connect.passphrase.label")}
      retry={prompt.retry}
      retryText={t("connect.passphrase.retry")}
      canSave={prompt.canSave}
      hideCredentialSaving={hideCredentialSaving}
      onSubmit={(passphrase, save) => onAnswer({ type: "passphrase", passphrase, save })}
      onCancel={() => onAnswer({ type: "passphrase", passphrase: null })}
    />
  );
}

/**
 * The server's questions (e.g. a one-time code), one field each, as sent. Web addresses in
 * them are links; the handshake time left stands still while the questions are open.
 */
function KeyboardInteractiveQuestion({
  prompt,
  onAnswer,
}: {
  prompt: Extract<ConnectPrompt, { type: "keyboardInteractive" }>;
  onAnswer: Props["onAnswer"];
}) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const shown = (text: string) => privacy.text(text, [prompt.host]);
  const [answers, setAnswers] = useState(() => prompt.prompts.map(() => ""));
  return (
    <form
      className="grid gap-3.5"
      onSubmit={(event) => {
        event.preventDefault();
        onAnswer({ type: "keyboardInteractive", answers });
      }}
    >
      <DialogHeader>
        <DialogTitle>
          {shown(prompt.name) || t("connect.keyboardInteractive.title", { user: prompt.user, host: privacy.address(prompt.host) })}
        </DialogTitle>
        <DialogDescription className="whitespace-pre-line">
          {prompt.instructions ? <LinkedText text={prompt.instructions} shown={shown} /> : t("connect.keyboardInteractive.description")}
        </DialogDescription>
      </DialogHeader>
      {prompt.timeLeftMs != null && (
        <p className="text-muted-foreground text-xs">
          {t("connect.keyboardInteractive.timeLeft", { seconds: Math.ceil(prompt.timeLeftMs / 1000) })}
        </p>
      )}
      {prompt.prompts.map((question, index) => {
        const inputId = `prompt-${prompt.id}-answer-${index}`;
        return (
          <div key={index} className="grid gap-1.5">
            <Label htmlFor={inputId} className="text-xs whitespace-pre-line">
              <LinkedText text={question.text} shown={shown} />
            </Label>
            <Input
              id={inputId}
              type={question.echo ? "text" : "password"}
              autoFocus={index === 0}
              autoComplete={question.kind === "oneTimeCode" ? "one-time-code" : "off"}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              className="h-8"
              value={answers[index]}
              onChange={(event) => {
                const value = event.target.value;
                setAnswers((all) => all.map((a, i) => (i === index ? value : a)));
              }}
            />
          </div>
        );
      })}
      <FormFooter onCancel={() => onAnswer({ type: "keyboardInteractive", answers: null })} />
    </form>
  );
}

function HostKeyQuestion({
  prompt,
  onAnswer,
}: {
  prompt: Extract<ConnectPrompt, { type: "hostKey" }>;
  onAnswer: Props["onAnswer"];
}) {
  const { t } = useTranslation();
  const host = usePrivacy().address(prompt.host);
  const target = prompt.port === 22 ? host : `${host}:${prompt.port}`;
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("connect.hostKey.title")}</DialogTitle>
        <DialogDescription>{t("connect.hostKey.body", { host: target })}</DialogDescription>
      </DialogHeader>
      <dl className="bg-muted rounded-lg border px-3.5 py-3">
        <dt className="text-muted-foreground text-xs">
          {t("connect.hostKey.fingerprintLabel", { algorithm: prompt.algorithm })}
        </dt>
        <dd className="mt-1 font-mono break-all select-all">{prompt.fingerprint}</dd>
      </dl>
      <p className="text-muted-foreground text-xs">{t("connect.hostKey.hint")}</p>
      <DialogFooter>
        <Button variant="outline" size="sm" autoFocus onClick={() => onAnswer(refusal(prompt))}>
          {t("connect.hostKey.reject")}
        </Button>
        <Button variant="outline" size="sm" onClick={() => onAnswer({ type: "hostKey", decision: "trustForRun" })}>
          {t("connect.hostKey.trustForRun")}
        </Button>
        <Button size="sm" onClick={() => onAnswer({ type: "hostKey", decision: "saveAndTrust" })}>
          {t("connect.hostKey.saveAndTrust")}
        </Button>
      </DialogFooter>
    </>
  );
}

function PasswordQuestion({
  prompt,
  onAnswer,
  hideCredentialSaving,
}: {
  prompt: Extract<ConnectPrompt, { type: "password" }>;
  onAnswer: Props["onAnswer"];
  hideCredentialSaving: Props["hideCredentialSaving"];
}) {
  const { t } = useTranslation();
  const prefix = prompt.proxy ? "proxy.prompt" : "connect.password";
  return (
    <SecretPromptForm
      inputId={`prompt-${prompt.id}-password`}
      title={t(`${prefix}.title`, { user: prompt.user, host: usePrivacy().address(prompt.host) })}
      description={t(`${prefix}.description`)}
      label={t(`${prefix}.label`)}
      retry={prompt.retry}
      retryText={t(`${prefix}.retry`)}
      canSave={prompt.canSave}
      hideCredentialSaving={hideCredentialSaving}
      onSubmit={(password, save) => onAnswer({ type: "password", password, save })}
      onCancel={() => onAnswer({ type: "password", password: null })}
    />
  );
}
