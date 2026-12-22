import { ChevronRight } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ConnectErrorPanel } from "@/features/connect/ConnectErrorPanel";
import { ConnectPromptDialog } from "@/features/connect/ConnectPromptDialog";
import { ConnectionSteps } from "@/features/connect/ConnectionView";
import { updateConnectionSteps, type ObservedProgress } from "@/features/connect/connection-details";
import { ProxyFields } from "@/features/connect/ProxyFields";
import { SshCommandNotes } from "@/features/connect/SshCommandNotes";
import { usePastedSsh } from "@/features/connect/pasted-ssh";
import type { SshCommandHost } from "@/features/connect/ssh-command";
import { inheritedProxyForm } from "@/features/connect/proxy-form";
import { readCommandError, refusal, type CommandError, type ConnectPrompt, type PromptAnswer } from "@/lib/ipc/connect";
import type { testHostConnection } from "@/lib/ipc/connections";
import type { ForwardDraft } from "@/lib/ipc/forwards";
import { agentPermissions, hostIcons, inTerminalDownloadAnswers, isTemporaryHost, type DetectedOs, type DurableSupport, type Group, type GroupId, type Host, type HostDefaultField, type HostDraft, type HostId, type TerminalBackspace, type TerminalCharset } from "@/lib/ipc/hosts";
import type { listSshKeys } from "@/lib/ipc/ssh-keys";
import { cn } from "@/lib/utils";
import { ansiHues } from "@/theme/monogram-ink";
import { TerminalSchemeSelect } from "@/features/terminal/TerminalSchemeSelect";
import { useTerminalPrefs } from "@/features/terminal/terminal-prefs-context";
import { KeyFileMenu } from "@/features/ssh-keys/KeyFileMenu";
import { isTerminalColorScheme } from "@/theme/terminal-themes";
import { ClearCredentialsButton } from "./ClearCredentialsButton";
import { HostMonogram } from "./HostMonogram";
import { HostTagInput } from "./HostTagInput";
import { InheritedNote } from "./InheritedNote";
import { LoginCommandsField } from "./LoginCommandsField";
import { TerminalOptionsFields } from "./TerminalOptionsFields";
import { inheritedValue } from "./group-defaults";
import { appendHostTag } from "./host-tags";
import { emptyHostForm, hostFormFrom, parseHostForm, type HostEditorFocus, type HostFormField, type HostFormResult, type HostFormValues } from "./hostForm";

export type Removal = { kind: "host"; host: Host } | { kind: "group"; group: Group };

/** Confirms deleting a Host or a Group. */
export function ConfirmRemoveDialogContent({
  removal,
  onConfirm,
  onCancel,
}: {
  removal: Removal;
  onConfirm(): void;
  onCancel(): void;
}) {
  const { t } = useTranslation();
  const isHost = removal.kind === "host";
  const name = isHost ? removal.host.name : removal.group.name;
  return (
    <DialogContent showCloseButton={false} className="max-w-[calc(100%-2rem)] p-5 sm:max-w-120">
      <DialogHeader>
        <DialogTitle>{isHost ? t("hosts.deleteHostTitle", { name }) : t("hosts.deleteGroupTitle", { name })}</DialogTitle>
        <DialogDescription>{isHost ? t("hosts.deleteHostBody") : t("hosts.deleteGroupBody")}</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" autoFocus onClick={onCancel}>
          {t("hosts.cancel")}
        </Button>
        <Button type="button" variant="destructive" size="sm" onClick={onConfirm}>
          {t("hosts.delete")}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

const fields: { field: Extract<HostFormField, "name" | "address" | "port" | "user">; inputMode?: "numeric" }[] = [
  { field: "name" },
  { field: "address" },
  { field: "port", inputMode: "numeric" },
  { field: "user" },
];

/** Sentinel for "no Jump host": Radix Select reserves the empty string for clearing. */
const NO_JUMP_HOST = "none";
const AUTOMATIC = "automatic";
const HOST_ICON_CHOICES = [AUTOMATIC, ...hostIcons] as const;
const HOST_COLOR_CHOICES = [AUTOMATIC, ...ansiHues] as const;

const advancedFieldIds = {
  terminalScheme: "host-form-terminal-scheme",
  defaultDirectory: "host-form-default-directory",
  keepaliveSeconds: "host-form-keepalive-seconds",
  postLoginCommands: "host-form-post-login-0-delay",
  terminalDirectory: "host-form-terminal-directory",
  terminalType: "host-form-terminal-type",
  environment: "host-form-environment-0-name",
  idleKeepaliveSeconds: "host-form-idle-keepalive-seconds",
  portKnock: "host-form-port-knock",
  portKnockDelayMs: "host-form-port-knock-delay",
  proxyAddress: "host-form-proxy-address",
  proxyPort: "host-form-proxy-port",
  proxyUsername: "host-form-proxy-username",
  proxyCommand: "host-form-proxy-command",
};

/** Why Durable Terminal cannot be used on this Host, and whether that rules it out. */
function durableNote(
  t: TFunction,
  support: DurableSupport | null,
  detectedOs: DetectedOs | undefined,
): { text: string; blocks: boolean } | null {
  const reason = support && !support.included ? { kind: "notIncluded" as const } : support?.unavailable;
  switch (reason?.kind) {
    case "notIncluded":
      return { text: t("hosts.durableTerminalUnavailable.notIncluded"), blocks: true };
    case "unsupportedSystem":
      return { text: t("hosts.durableTerminalUnavailable.unsupportedSystem", { system: reason.system }), blocks: true };
    case "homeTooLong":
      return { text: t("hosts.durableTerminalUnavailable.homeTooLong", { home: reason.home }), blocks: true };
    case "helperChanged":
      return { text: t("hosts.durableTerminalUnavailable.helperChanged"), blocks: false };
    case "failed":
      return { text: t("hosts.durableTerminalUnavailable.failed", { reason: reason.reason }), blocks: false };
  }
  if (detectedOs === "macos" || detectedOs === "freebsd") {
    return { text: t("hosts.durableTerminalUnavailable.linuxOnly"), blocks: true };
  }
  return null;
}

type ConnectionTestState =
  | { status: "testing" }
  | { status: "succeeded"; values: HostFormValues }
  | { status: "failed"; values: HostFormValues; error: CommandError };

/** The Host editor creates a Host, edits one, or saves a Temporary Host. */
export function HostFormDialogContent({
  host,
  hosts,
  groups = [],
  groupId = null,
  groupName,
  seed,
  save,
  testConnection,
  redetectOs,
  durableSupport,
  listKeys,
  onSaved,
  onCancel,
  focus,
}: {
  host?: Host;
  /** Hosts that can be picked as the Jump host. */
  hosts: Host[];
  /** Every Group, for the values the Host takes from its Groups. */
  groups?: Group[];
  /** The Group a new Host goes into (an edited Host keeps its own). */
  groupId?: GroupId | null;
  /** The current Group or, when creating a Host, the selected Group. */
  groupName?: string;
  /** A new Host filled from a pasted `ssh` command (its Port forwards are saved with it). */
  seed?: SshCommandHost;
  save: (draft: HostDraft, id?: HostId, forwards?: readonly ForwardDraft[]) => Promise<Host>;
  testConnection: typeof testHostConnection;
  redetectOs: (id: HostId) => Promise<void>;
  /** Whether this Host can have Durable Terminals; absent offers them unchecked. */
  durableSupport?: (id?: HostId) => Promise<DurableSupport>;
  /** The SSH keys to pick the key file from; absent leaves only typing it. */
  listKeys?: typeof listSshKeys;
  onSaved: (host: Host) => void;
  onCancel: () => void;
  /** Open at this field (a connect error's fix) instead of the name. */
  focus?: HostEditorFocus;
}) {
  const { t } = useTranslation();
  const { prefs: { importedSchemes } } = useTerminalPrefs();
  const temporary = host !== undefined && isTemporaryHost(host);
  const [values, setValues] = useState<HostFormValues>(() => {
    if (!host) return seed?.form ?? emptyHostForm;
    const initial = hostFormFrom(host, importedSchemes);
    const focused = focus === "key" ? { ...initial, authType: "key" as const, identitiesOnly: true } : initial;
    return temporary ? { ...focused, name: "" } : focused;
  });
  const [tagInput, setTagInput] = useState("");
  const [errors, setErrors] = useState<Extract<HostFormResult, { ok: false }>["errors"]>({});
  const [saveError, setSaveError] = useState<{ message: string; field?: keyof typeof advancedFieldIds } | null>(null);
  const [saving, setSaving] = useState(false);
  const [osRequest, setOsRequest] = useState<"idle" | "requesting" | "failed">("idle");
  const [advancedOpen, setAdvancedOpen] = useState((seed !== undefined && !seed.quick) || focus === "key");
  /** A new Host's pasted `ssh` command and what it gave. */
  const [command, setCommand] = useState("");
  const [fromCommand, setFromCommand] = useState(seed);
  const pasted = usePastedSsh(command, hosts);
  /** The command text last applied: a change to the Host list alone never overwrites edits. */
  const [appliedCommand, setAppliedCommand] = useState("");
  if (pasted.kind === "command" && appliedCommand !== command) {
    setAppliedCommand(command);
    const { form, quick } = pasted.host;
    // The name follows the command until the user types one of their own.
    const previousName = fromCommand?.form.name ?? "";
    setFromCommand(pasted.host);
    setValues((v) => ({
      ...v,
      name: v.name === "" || v.name === previousName ? form.name : v.name,
      address: form.address,
      port: form.port,
      user: form.user,
      jumpHost: form.jumpHost,
      authType: form.authType,
      identityFile: form.identityFile,
      identitiesOnly: form.identitiesOnly,
      forwardAgent: form.forwardAgent,
      forwardX11: form.forwardX11,
      allowLegacyAlgorithms: form.allowLegacyAlgorithms,
      keepaliveSeconds: form.keepaliveSeconds,
    }));
    if (!quick) setAdvancedOpen(true);
  }
  const [connectionTest, setConnectionTest] = useState<ConnectionTestState | null>(null);
  const [testSteps, setTestSteps] = useState<ObservedProgress[]>([]);
  const [testPrompt, setTestPrompt] = useState<{ prompt: ConnectPrompt; answer(answer: PromptAnswer): void } | null>(null);
  const testAbort = useRef<AbortController | null>(null);
  const savingTemporaryHost = temporary && saving;
  const testing = connectionTest?.status === "testing";
  const result = connectionTest && connectionTest.status !== "testing" && connectionTest.values === values
    ? connectionTest : null;

  useEffect(() => () => testAbort.current?.abort(), []);

  const [support, setSupport] = useState<DurableSupport | null>(null);
  const hostId = host?.id;
  useEffect(() => {
    if (!durableSupport || temporary) return;
    let current = true;
    durableSupport(hostId).then((answer) => { if (current) setSupport(answer); }, () => {});
    return () => { current = false; };
  }, [durableSupport, hostId, temporary]);
  const durable = durableNote(t, support, host?.detectedOs);
  const hostGroupId = host ? host.groupId : groupId;
  const from = <F extends HostDefaultField>(field: F) => inheritedValue(groups, hostGroupId, field, host?.id);
  const inheritedUser = from("user");
  const inheritedPort = from("port");
  const inheritedJump = from("jumpHost");
  const inheritedTags = from("tags");
  const inheritedProxy = from("proxy");
  const inheritedKeepalive = from("keepaliveSeconds");
  const inheritedScheme = from("terminalScheme");

  useLayoutEffect(() => {
    const field = saveError?.field ?? Object.keys(advancedFieldIds).find(
      (field) => errors[field as HostFormField],
    ) as keyof typeof advancedFieldIds | undefined;
    if (field) document.getElementById(advancedFieldIds[field])?.focus();
  }, [errors, saveError]);

  const schemeError = saveError?.field === "terminalScheme";
  const directoryError = saveError?.field === "defaultDirectory";
  const saveErrorMessage = saveError && (
    <p id="host-form-save-error" role="alert" className="text-destructive text-xs">
      {saveError.message}
    </p>
  );

  const validate = (purpose: "save" | "test") => {
    const { terminalScheme } = values;
    const result = parseHostForm({
      ...values,
      tags: appendHostTag(values.tags, tagInput),
      terminalScheme: isTerminalColorScheme(terminalScheme, importedSchemes) ? terminalScheme : undefined,
    }, purpose, { user: inheritedUser !== undefined });
    setErrors(result.ok ? {} : result.errors);
    if (result.ok) return result.draft;
    if (Object.keys(result.errors).some((field) => field in advancedFieldIds)) setAdvancedOpen(true);
  };

  const runTest = async () => {
    if (testAbort.current || saving) return;
    setConnectionTest(null);
    setTestSteps([]);
    setSaveError(null);
    const draft = validate("test");
    if (!draft) return;

    const controller = new AbortController();
    const { signal } = controller;
    testAbort.current = controller;
    setConnectionTest({ status: "testing" });
    try {
      await testConnection(draft, host?.id, (prompt) => new Promise((resolve) => {
        if (signal.aborted) {
          resolve(refusal(prompt));
          return;
        }
        const cancel = () => resolve(refusal(prompt));
        signal.addEventListener("abort", cancel, { once: true });
        setTestPrompt({
          prompt,
          answer(answer) {
            signal.removeEventListener("abort", cancel);
            setTestPrompt(null);
            resolve(answer);
          },
        });
      }), hostGroupId, (progress) => {
        if (!signal.aborted) setTestSteps((steps) => updateConnectionSteps(steps, { ...progress, receivedAt: performance.now() }));
      });
      if (!signal.aborted) setConnectionTest({ status: "succeeded", values });
    } catch (e: unknown) {
      if (!signal.aborted) setConnectionTest({ status: "failed", values, error: readCommandError(e) });
    } finally {
      testAbort.current = null;
    }
  };

  return (
    <DialogContent
      showCloseButton={false}
      className="max-h-[calc(100vh-2rem)] max-w-[calc(100%-2rem)] overflow-y-auto p-5 sm:max-w-120"
      onEscapeKeyDown={(event) => { if (savingTemporaryHost) event.preventDefault(); }}
      onInteractOutside={(event) => { if (savingTemporaryHost) event.preventDefault(); }}
    >
      <form
        className="grid gap-3.5"
        onSubmit={(event) => {
          event.preventDefault();
          if (testAbort.current || saving) return;
          setSaveError(null);
          const draft = validate("save");
          if (!draft) return;
          setSaving(true);
          (fromCommand && !host ? save(draft, undefined, fromCommand.forwards) : save(draft, host?.id)).then(onSaved, (e: unknown) => {
            const error = readCommandError(e);
            const field = error.kind === "invalid" && error.details?.field;
            const advancedField = typeof field === "string" && Object.hasOwn(advancedFieldIds, field)
              ? field as keyof typeof advancedFieldIds : undefined;
            if (advancedField) setAdvancedOpen(true);
            let message = error.message;
            if (error.kind === "temporaryHostUnavailable") message = t("quickConnect.noLongerAvailable");
            if (error.kind === "duplicateHostId") message = t("quickConnect.alreadySaved");
            if (advancedField === "proxyAddress" || advancedField === "proxyPort" || advancedField === "proxyUsername" || advancedField === "proxyCommand") {
              setErrors({ [advancedField]: advancedField });
            } else {
              setSaveError({ message, field: advancedField });
            }
            setSaving(false);
          });
        }}
      >
        <DialogHeader>
          <DialogTitle>{t(temporary ? "quickConnect.saveAsHost" : host ? "hosts.edit" : "hosts.new")}</DialogTitle>
          <DialogDescription>{t(temporary ? "quickConnect.saveAsHostDescription" : host ? "hosts.editDescription" : "hosts.newDescription")}</DialogDescription>
        </DialogHeader>
        <section aria-labelledby="host-form-basic" className="grid gap-3.5">
          <h3 id="host-form-basic" className="text-sm font-semibold">{t("hosts.basicInfo")}</h3>
          {!host && (
            <div className="grid gap-1.5">
              <Label htmlFor="host-form-ssh-command" className="text-xs">{t("sshCommand.field")}</Label>
              <Input
                id="host-form-ssh-command"
                className="h-8 font-mono"
                dir="ltr"
                value={command}
                placeholder={t("sshCommand.placeholder")}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                aria-describedby="host-form-ssh-command-notes"
                onChange={(event) => {
                  setCommand(event.target.value);
                  if (!event.target.value.trim()) {
                    setFromCommand(undefined);
                    setAppliedCommand("");
                  }
                }}
              />
              <div id="host-form-ssh-command-notes">
                {command.trim() !== "" && (pasted.kind === "none" || pasted.kind === "unreadable") && (
                  <p className="text-muted-foreground text-xs">{t("sshCommand.unreadable")}</p>
                )}
                {fromCommand && <SshCommandNotes host={fromCommand} />}
              </div>
            </div>
          )}
          {fields.map(({ field, inputMode }) => {
            const id = `host-form-${field}`;
            const error = errors[field];
            const inherited = field === "user" ? inheritedUser : field === "port" ? inheritedPort : undefined;
            const inheritedId = `${id}-inherited`;
            const describedBy = [error && `${id}-error`, inherited && inheritedId].filter(Boolean).join(" ") || undefined;
            return (
              <div key={field} className="grid gap-1.5">
                <Label htmlFor={id} className="text-xs">
                  {t(`hosts.fields.${field}`)}
                </Label>
                <Input
                  id={id}
                  className={cn("h-8", field === "address" && "font-mono")}
                  value={values[field]}
                  placeholder={inherited ? String(inherited.value) : field === "port" ? "22" : undefined}
                  inputMode={inputMode}
                  autoFocus={field === "name" && focus === undefined}
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={describedBy}
                  onChange={(event) => setValues((v) => ({ ...v, [field]: event.target.value }))}
                />
                {error && (
                  <p id={`${id}-error`} className="text-destructive text-xs">
                    {t(`hosts.errors.${error}`)}
                  </p>
                )}
                <InheritedNote
                  id={inheritedId}
                  from={inherited?.group}
                  value={inherited && String(inherited.value)}
                  own={(values[field] ?? "").trim() !== ""}
                  onReset={() => setValues((v) => ({ ...v, [field]: "" }))}
                />
              </div>
            );
          })}
          <div className="grid gap-1.5">
            <Label htmlFor="host-form-auth" className="text-xs">
              {t("hosts.fields.auth")}
            </Label>
            <Select
              value={values.authType}
              onValueChange={(value) => {
                if (value === "auto" || value === "password" || value === "key") {
                  setValues((v) => ({ ...v, authType: value }));
                }
              }}
            >
              <SelectTrigger id="host-form-auth" size="sm" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">{t("hosts.auth.auto")}</SelectItem>
                <SelectItem value="password">{t("hosts.auth.password")}</SelectItem>
                <SelectItem value="key">{t("hosts.auth.key")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {values.authType === "key" && (
            <div className="grid gap-1.5">
              <Label htmlFor="host-form-identityFile" className="text-xs">
                {t("hosts.fields.identityFile")}
              </Label>
              <div className="flex items-center gap-1.5">
                <Input
                  id="host-form-identityFile"
                  className="h-8 font-mono"
                  autoFocus={focus === "key"}
                  value={values.identityFile}
                  placeholder="~/.ssh/id_ed25519"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-invalid={errors.identityFile ? true : undefined}
                  aria-describedby={errors.identityFile ? "host-form-identityFile-error" : undefined}
                  onChange={(event) => setValues((v) => ({ ...v, identityFile: event.target.value }))}
                />
                {listKeys && (
                  <KeyFileMenu list={listKeys} onPick={(identityFile) => setValues((v) => ({ ...v, identityFile }))} />
                )}
              </div>
              {errors.identityFile && (
                <p id="host-form-identityFile-error" className="text-destructive text-xs">
                  {t(`hosts.errors.${errors.identityFile}`)}
                </p>
              )}
            </div>
          )}
          <dl className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
            <dt>{t("hosts.fields.group")}</dt>
            <dd className="text-muted-foreground break-all">{groupName ?? t("hosts.topLevel")}</dd>
          </dl>
          <HostTagInput
            hosts={hosts}
            tags={values.tags}
            value={tagInput}
            onInput={setTagInput}
            onChange={(tags) => setValues((current) => ({ ...current, tags }))}
          />
          <InheritedNote
            id="host-form-tags-inherited"
            from={inheritedTags?.group}
            value={inheritedTags?.value.join(", ")}
            own={values.tags.length > 0}
            onReset={() => setValues((current) => ({ ...current, tags: [] }))}
          />
          <div className="grid gap-1.5">
            <Label htmlFor="host-form-icon" className="text-xs">{t("hosts.fields.icon")}</Label>
            <Select
              value={values.icon ?? AUTOMATIC}
              onValueChange={(value) => setValues((current) => ({
                ...current, icon: hostIcons.find((icon) => icon === value),
              }))}
            >
              <SelectTrigger id="host-form-icon" size="sm" className="w-full">
                <SelectValue>{t(`hosts.icons.${values.icon ?? AUTOMATIC}`)}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {HOST_ICON_CHOICES.map((choice) => {
                  const label = t(`hosts.icons.${choice}`);
                  const icon = choice === AUTOMATIC ? undefined : choice;
                  return (
                    <SelectItem key={choice} value={choice} textValue={label}>
                      <HostMonogram host={{ id: host?.id ?? "", name: values.name, icon, color: values.color, detectedOs: host?.detectedOs }} />
                      {label}
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
            {host && !temporary && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-muted-foreground text-xs" role="status">
                  {host.detectedOs
                    ? t("hosts.osDetection.result", {
                      system: host.detectedOs === "debian" || host.detectedOs === "unknown"
                        ? t(`hosts.osDetection.${host.detectedOs}`)
                        : t(`hosts.icons.${host.detectedOs}`),
                    })
                    : t("hosts.osDetection.pending")}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={osRequest === "requesting"}
                  onClick={() => {
                    setOsRequest("requesting");
                    redetectOs(host.id).then(() => setOsRequest("idle"), () => setOsRequest("failed"));
                  }}
                >
                  {t("hosts.osDetection.redetect")}
                </Button>
                {osRequest === "failed" && <p role="alert" className="text-destructive text-xs">{t("hosts.osDetection.failed")}</p>}
              </div>
            )}
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="host-form-color" className="text-xs">{t("hosts.fields.color")}</Label>
            <Select
              value={values.color ?? AUTOMATIC}
              onValueChange={(value) => setValues((current) => ({
                ...current, color: ansiHues.find((color) => color === value),
              }))}
            >
              <SelectTrigger id="host-form-color" size="sm" className="w-full">
                <SelectValue>{t(`hosts.colors.${values.color ?? AUTOMATIC}`)}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {HOST_COLOR_CHOICES.map((choice) => {
                  const color = choice === AUTOMATIC ? undefined : choice;
                  const label = t(`hosts.colors.${choice}`);
                  return (
                    <SelectItem key={choice} value={choice} textValue={label}>
                      {(host || color) && (
                        <HostMonogram host={{ id: host?.id ?? "", name: values.name, icon: values.icon, color, detectedOs: host?.detectedOs }} />
                      )}
                      {label}
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="host-form-jumpHost" className="text-xs">
              {t("hosts.fields.jumpHost")}
            </Label>
            <Select
              value={values.jumpHost || NO_JUMP_HOST}
              onValueChange={(value) => setValues((v) => ({ ...v, jumpHost: value === NO_JUMP_HOST ? "" : value }))}
            >
              <SelectTrigger id="host-form-jumpHost" size="sm" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_JUMP_HOST}>
                  {inheritedJump
                    ? t("hosts.inherited.fromValue", {
                      group: inheritedJump.group.name,
                      value: hosts.find((candidate) => candidate.id === inheritedJump.value)?.name ?? "",
                    })
                    : t("hosts.noJumpHost")}
                </SelectItem>
                {hosts.map((host) => (
                  <SelectItem key={host.id} value={host.id}>
                    {host.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {values.jumpHost && (
              <InheritedNote
                id="host-form-jumpHost-inherited"
                from={inheritedJump?.group}
                own
                onReset={() => setValues((v) => ({ ...v, jumpHost: "" }))}
              />
            )}
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="host-form-notes" className="text-xs">{t("hosts.fields.notes")}</Label>
            <textarea
              id="host-form-notes"
              rows={3}
              className="border-input bg-surface hover:border-[var(--border-strong)] focus-visible:border-ring focus-visible:ring-ring/50 w-full min-w-0 resize-y rounded-md border px-3 py-2 text-sm transition-[color,border-color,box-shadow] duration-150 outline-none focus-visible:ring-[3px]"
              value={values.notes}
              aria-describedby="host-form-notes-hint"
              onChange={(event) => setValues((v) => ({ ...v, notes: event.target.value }))}
            />
            <p id="host-form-notes-hint" className="text-muted-foreground text-xs">{t("hosts.notesHint")}</p>
          </div>
        </section>
        <div className="border-t pt-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="w-full justify-between"
            aria-expanded={advancedOpen}
            aria-controls="host-form-advanced"
            onClick={() => setAdvancedOpen((open) => !open)}
          >
            {t("hosts.advanced")}
            <ChevronRight aria-hidden="true" className={cn("text-muted-foreground", advancedOpen && "rotate-90")} />
          </Button>
          <div id="host-form-advanced" hidden={!advancedOpen}>
            <div className="grid gap-3.5 pt-2">
              {!temporary && (
                <div className="grid gap-1.5">
                  <Label htmlFor="host-form-agent-access" className="text-xs">{t("agentAccess.title")}</Label>
                  <Select
                    value={values.agentAccess}
                    onValueChange={(agentAccess) => {
                      const permission = agentPermissions.find((option) => option === agentAccess);
                      if (permission) setValues((previous) => ({ ...previous, agentAccess: permission }));
                    }}
                  >
                    <SelectTrigger id="host-form-agent-access" aria-describedby="host-form-agent-access-hint" className="h-8">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {agentPermissions.map((permission) => (
                        <SelectItem key={permission} value={permission}>{t(`agentAccess.permission.${permission}`)}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p id="host-form-agent-access-hint" className="text-muted-foreground text-xs">{t("agentAccess.hostHint")}</p>
                </div>
              )}
              <div className="flex items-start gap-2">
                <Checkbox
                  id="host-form-open-on-startup"
                  checked={values.openOnStartup}
                  aria-describedby="host-form-open-on-startup-hint"
                  onCheckedChange={(checked) => setValues((v) => ({ ...v, openOnStartup: checked === true }))}
                />
                <div className="grid gap-1.5">
                  <Label htmlFor="host-form-open-on-startup" className="text-xs">
                    {t("hosts.fields.openOnStartup")}
                  </Label>
                  <p id="host-form-open-on-startup-hint" className="text-muted-foreground text-xs">
                    {t("hosts.openOnStartupHint")}
                  </p>
                </div>
              </div>
              <div className="flex items-start gap-2">
                <Checkbox
                  id="host-form-identities-only"
                  checked={values.identitiesOnly}
                  aria-describedby="host-form-identities-only-hint"
                  onCheckedChange={(checked) => setValues((v) => ({ ...v, identitiesOnly: checked === true }))}
                />
                <div className="grid gap-1.5">
                  <Label htmlFor="host-form-identities-only" className="text-xs">
                    {t("hosts.fields.identitiesOnly")}
                  </Label>
                  <p id="host-form-identities-only-hint" className="text-muted-foreground text-xs">
                    {t("hosts.identitiesOnlyHint")}
                  </p>
                </div>
              </div>
              <div className="flex items-start gap-2">
                <Checkbox
                  id="host-form-forward-agent"
                  checked={values.forwardAgent}
                  aria-describedby="host-form-forward-agent-hint"
                  onCheckedChange={(checked) => setValues((v) => ({ ...v, forwardAgent: checked === true }))}
                />
                <div className="grid gap-1.5">
                  <Label htmlFor="host-form-forward-agent" className="text-xs">
                    {t("hosts.fields.forwardAgent")}
                  </Label>
                  <p id="host-form-forward-agent-hint" className="text-muted-foreground text-xs">
                    {t("hosts.forwardAgentHint")}
                  </p>
                </div>
              </div>
              <div className="flex items-start gap-2">
                <Checkbox
                  id="host-form-forward-x11"
                  checked={values.forwardX11}
                  aria-describedby="host-form-forward-x11-hint"
                  onCheckedChange={(checked) => setValues((v) => ({ ...v, forwardX11: checked === true }))}
                />
                <div className="grid gap-1.5">
                  <Label htmlFor="host-form-forward-x11" className="text-xs">
                    {t("hosts.fields.forwardX11")}
                  </Label>
                  <p id="host-form-forward-x11-hint" className="text-muted-foreground text-xs">
                    {t("hosts.forwardX11Hint")}
                  </p>
                </div>
              </div>
              <div className="flex items-start gap-2">
                <Checkbox
                  id="host-form-allow-legacy-algorithms"
                  checked={values.allowLegacyAlgorithms}
                  aria-describedby="host-form-allow-legacy-algorithms-hint"
                  onCheckedChange={(checked) => setValues((v) => ({ ...v, allowLegacyAlgorithms: checked === true }))}
                />
                <div className="grid gap-1.5">
                  <Label htmlFor="host-form-allow-legacy-algorithms" className="text-xs">
                    {t("hosts.fields.allowLegacyAlgorithms")}
                  </Label>
                  <p id="host-form-allow-legacy-algorithms-hint" className="text-muted-foreground text-xs">
                    {t("hosts.allowLegacyAlgorithmsHint")}
                  </p>
                </div>
              </div>
              {!temporary && (
                <div className="grid gap-1.5">
                  <Label htmlFor="host-form-in-terminal-downloads" className="text-xs">{t("hosts.fields.inTerminalDownloads")}</Label>
                  <Select
                    value={values.inTerminalDownloads}
                    onValueChange={(value) => {
                      const answer = inTerminalDownloadAnswers.find((option) => option === value);
                      if (answer) setValues((previous) => ({ ...previous, inTerminalDownloads: answer }));
                    }}
                  >
                    <SelectTrigger id="host-form-in-terminal-downloads" aria-describedby="host-form-in-terminal-downloads-hint" className="h-8">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {inTerminalDownloadAnswers.map((answer) => (
                        <SelectItem key={answer} value={answer}>{t(`hosts.inTerminalDownloads.${answer}`)}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p id="host-form-in-terminal-downloads-hint" className="text-muted-foreground text-xs">{t("hosts.inTerminalDownloadsHint")}</p>
                </div>
              )}
              {!temporary && (
                <div className="flex items-start gap-2">
                  <Checkbox
                    id="host-form-elevated-files"
                    checked={values.elevatedFiles}
                    aria-describedby="host-form-elevated-files-hint"
                    onCheckedChange={(checked) => setValues((v) => ({ ...v, elevatedFiles: checked === true }))}
                  />
                  <div className="grid gap-1.5">
                    <Label htmlFor="host-form-elevated-files" className="text-xs">
                      {t("hosts.fields.elevatedFiles")}
                    </Label>
                    <p id="host-form-elevated-files-hint" className="text-muted-foreground text-xs">
                      {t("hosts.elevatedFilesHint")}
                    </p>
                  </div>
                </div>
              )}
              {!temporary && (
                <div className="flex items-start gap-2">
                  <Checkbox
                    id="host-form-durable-terminal"
                    checked={values.durableTerminal}
                    disabled={durable?.blocks}
                    aria-describedby={durable ? "host-form-durable-terminal-hint host-form-durable-terminal-unavailable" : "host-form-durable-terminal-hint"}
                    onCheckedChange={(checked) => setValues((v) => ({ ...v, durableTerminal: checked === true }))}
                  />
                  <div className="grid gap-1.5">
                    <Label htmlFor="host-form-durable-terminal" className="text-xs">
                      {t("hosts.fields.durableTerminal")}
                    </Label>
                    <p id="host-form-durable-terminal-hint" className="text-muted-foreground text-xs">
                      {t("hosts.durableTerminalHint")}
                    </p>
                    {durable && (
                      <p id="host-form-durable-terminal-unavailable" className="text-muted-foreground text-xs">
                        {durable.text}
                      </p>
                    )}
                  </div>
                </div>
              )}
              <div className="grid gap-1.5">
                <ProxyFields
                  id="host-form-proxy"
                  values={values.proxy ?? inheritedProxyForm}
                  errors={errors}
                  onChange={(proxy) => setValues((v) => ({ ...v, proxy }))}
                />
                <InheritedNote
                  id="host-form-proxy-inherited"
                  from={inheritedProxy?.group}
                  own={values.proxy !== undefined && values.proxy.mode !== "inherit"}
                  onReset={() => setValues((v) => ({ ...v, proxy: undefined }))}
                />
                {values.jumpHost && <p className="text-muted-foreground text-xs">{t("proxy.jumpHint")}</p>}
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={advancedFieldIds.keepaliveSeconds} className="text-xs">
                  {t("hosts.fields.keepaliveSeconds")}
                </Label>
                <Input
                  id={advancedFieldIds.keepaliveSeconds}
                  className="h-8"
                  value={values.keepaliveSeconds ?? ""}
                  placeholder={inheritedKeepalive && String(inheritedKeepalive.value)}
                  inputMode="numeric"
                  aria-invalid={errors.keepaliveSeconds ? true : undefined}
                  aria-describedby={errors.keepaliveSeconds ? "host-form-keepalive-hint host-form-keepalive-error" : "host-form-keepalive-hint"}
                  onChange={(event) => setValues((v) => ({ ...v, keepaliveSeconds: event.target.value }))}
                />
                <p id="host-form-keepalive-hint" className="text-muted-foreground text-xs">
                  {t("hosts.keepaliveHint")}
                </p>
                <InheritedNote
                  id="host-form-keepalive-inherited"
                  from={inheritedKeepalive?.group}
                  value={inheritedKeepalive && String(inheritedKeepalive.value)}
                  own={(values.keepaliveSeconds ?? "").trim() !== ""}
                  onReset={() => setValues((v) => ({ ...v, keepaliveSeconds: "" }))}
                />
                {errors.keepaliveSeconds && (
                  <p id="host-form-keepalive-error" className="text-destructive text-xs">
                    {t("hosts.errors.keepaliveSeconds")}
                  </p>
                )}
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={advancedFieldIds.portKnock} className="text-xs">
                  {t("hosts.fields.portKnock")}
                </Label>
                <Input
                  id={advancedFieldIds.portKnock}
                  className="h-8 font-mono"
                  value={values.portKnock}
                  placeholder="7001, 7002/udp, 7003"
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  aria-invalid={errors.portKnock ? true : undefined}
                  aria-describedby={errors.portKnock ? "host-form-port-knock-hint host-form-port-knock-error" : "host-form-port-knock-hint"}
                  onChange={(event) => setValues((v) => ({ ...v, portKnock: event.target.value }))}
                />
                <p id="host-form-port-knock-hint" className="text-muted-foreground text-xs">
                  {t("hosts.portKnockHint")}
                </p>
                {values.jumpHost && values.portKnock.trim() !== "" && (
                  <p className="text-muted-foreground text-xs">{t("hosts.portKnockJumpHost")}</p>
                )}
                {errors.portKnock && (
                  <p id="host-form-port-knock-error" className="text-destructive text-xs">
                    {t("hosts.errors.portKnock")}
                  </p>
                )}
                {values.portKnock.trim() !== "" && (
                  <div className="grid gap-1.5">
                    <Label htmlFor={advancedFieldIds.portKnockDelayMs} className="text-xs">
                      {t("hosts.fields.portKnockDelayMs")}
                    </Label>
                    <Input
                      id={advancedFieldIds.portKnockDelayMs}
                      className="h-8 w-28"
                      value={values.portKnockDelayMs}
                      inputMode="numeric"
                      aria-invalid={errors.portKnockDelayMs ? true : undefined}
                      aria-describedby={errors.portKnockDelayMs ? "host-form-port-knock-delay-error" : undefined}
                      onChange={(event) => setValues((v) => ({ ...v, portKnockDelayMs: event.target.value }))}
                    />
                    {errors.portKnockDelayMs && (
                      <p id="host-form-port-knock-delay-error" className="text-destructive text-xs">
                        {t("hosts.errors.portKnockDelayMs")}
                      </p>
                    )}
                  </div>
                )}
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={advancedFieldIds.terminalScheme} className="text-xs">
                  {t("hosts.fields.terminalScheme")}
                </Label>
                <TerminalSchemeSelect
                  id={advancedFieldIds.terminalScheme}
                  aria-invalid={schemeError || undefined}
                  aria-describedby={schemeError ? "host-form-terminal-scheme-hint host-form-save-error" : "host-form-terminal-scheme-hint"}
                  value={values.terminalScheme}
                  importedSchemes={importedSchemes}
                  inheritLabel={inheritedScheme
                    ? t("hosts.inherited.from", { group: inheritedScheme.group.name })
                    : t("hosts.terminalSchemeInherit")}
                  onValueChange={(terminalScheme) => setValues((v) => ({ ...v, terminalScheme }))}
                />
                {values.terminalScheme && (
                  <InheritedNote
                    id="host-form-terminal-scheme-inherited"
                    from={inheritedScheme?.group}
                    own
                    onReset={() => setValues((v) => ({ ...v, terminalScheme: undefined }))}
                  />
                )}
                <p id="host-form-terminal-scheme-hint" className="text-muted-foreground text-xs">
                  {t("hosts.terminalSchemeHint")}
                </p>
                {schemeError && saveErrorMessage}
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={advancedFieldIds.defaultDirectory} className="text-xs">
                  {t("hosts.fields.defaultDirectory")}
                </Label>
                <Input
                  id={advancedFieldIds.defaultDirectory}
                  className="h-8 font-mono"
                  value={values.defaultDirectory ?? ""}
                  placeholder="~"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-invalid={directoryError || undefined}
                  aria-describedby={directoryError ? "host-form-default-directory-hint host-form-save-error" : "host-form-default-directory-hint"}
                  onChange={(event) => setValues((v) => ({ ...v, defaultDirectory: event.target.value }))}
                />
                <p id="host-form-default-directory-hint" className="text-muted-foreground text-xs">
                  {t("hosts.defaultDirectoryHint")}
                </p>
                {directoryError && saveErrorMessage}
              </div>
              <TerminalOptionsFields
                values={values}
                errors={errors}
                onChange={(change) => setValues((v) => ({ ...v, ...change }))}
              />
              <LoginCommandsField
                commands={values.postLoginCommands}
                invalid={errors.postLoginCommands !== undefined}
                onChange={(postLoginCommands) => setValues((v) => ({ ...v, postLoginCommands }))}
              />
              <div className="grid grid-cols-2 gap-3.5">
                <div className="grid gap-1.5">
                  <Label htmlFor="host-form-terminal-charset" className="text-xs">
                    {t("hosts.fields.terminalCharset")}
                  </Label>
                  <Select
                    value={values.terminalCharset}
                    onValueChange={(value) => setValues((v) => ({ ...v, terminalCharset: value as TerminalCharset }))}
                  >
                    <SelectTrigger id="host-form-terminal-charset" size="sm" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="utf8">UTF-8</SelectItem>
                      <SelectItem value="gbk">GBK</SelectItem>
                      <SelectItem value="big5">Big5</SelectItem>
                      <SelectItem value="latin1">Latin-1</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="host-form-terminal-backspace" className="text-xs">
                    {t("hosts.fields.terminalBackspace")}
                  </Label>
                  <Select
                    value={values.terminalBackspace}
                    onValueChange={(value) => setValues((v) => ({ ...v, terminalBackspace: value as TerminalBackspace }))}
                  >
                    <SelectTrigger id="host-form-terminal-backspace" size="sm" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="del">DEL</SelectItem>
                      <SelectItem value="ctrlH">Ctrl-H</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              {host && !temporary && <ClearCredentialsButton hostId={host.id} />}
            </div>
          </div>
        </div>
        {!saveError?.field && saveErrorMessage}
        {(testing || result) && (
          <ConnectionSteps
            host={{ id: testSteps.find((step) => !step.jumpHost)?.hostId ?? host?.id ?? "", name: values.name.trim() || values.address.trim() }}
            steps={testSteps}
            shell={false}
          />
        )}
        {testing && <p role="status" className="text-muted-foreground text-xs">{t("hosts.connectionTest.testing")}</p>}
        {result?.status === "succeeded" && <p role="status" className="text-success text-xs">{t("hosts.connectionTest.succeeded")}</p>}
        {result?.status === "failed" && <div className="text-sm [&>*]:m-0"><ConnectErrorPanel error={result.error} /></div>}
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" className="sm:mr-auto" disabled={testing || saving} onClick={() => void runTest()}>
            {t("hosts.connectionTest.action")}
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={savingTemporaryHost} onClick={onCancel}>
            {t("hosts.cancel")}
          </Button>
          <Button type="submit" size="sm" disabled={saving || testing}>
            {t("hosts.save")}
          </Button>
        </DialogFooter>
      </form>
      {testPrompt && <ConnectPromptDialog prompt={testPrompt.prompt} onAnswer={testPrompt.answer} open hideCredentialSaving />}
    </DialogContent>
  );
}
