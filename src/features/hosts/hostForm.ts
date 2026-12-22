import { defaultKnockDelayMs, formatKnockPorts, maxKnockDelayMs, parseKnockPorts } from "@/features/hosts/port-knock";
import { parseProxyForm, proxyFormFrom, type ProxyField, type ProxyFormValues } from "@/features/connect/proxy-form";
import type {
  AgentPermission, AltKey, EnvironmentVariable, Host, HostAuth, HostDefaultField, HostDraft, HostIcon, InTerminalDownloads, LoginCommand,
  TerminalBackspace, TerminalCharset, TerminalDelete,
} from "@/lib/ipc/hosts";
import type { AnsiHue } from "@/theme/monogram-ink";
import { isTerminalColorScheme, type ImportedTerminalScheme, type TerminalColorScheme } from "@/theme/terminal-themes";

/** The Host form's raw input values. */
export interface HostFormValues {
  name: string;
  address: string;
  port: string;
  user: string;
  tags: string[];
  icon?: HostIcon;
  color?: AnsiHue;
  /** The Jump host's id, or "" to connect directly. */
  jumpHost: string;
  authType: HostAuth["type"];
  /** Private key path; used when `authType` is `"key"`. */
  identityFile: string;
  identitiesOnly: boolean;
  forwardAgent: boolean;
  forwardX11: boolean;
  allowLegacyAlgorithms: boolean;
  openOnStartup: boolean;
  /** New Terminals run as Durable Terminals. */
  durableTerminal: boolean;
  /** File panels open with Elevated file access. */
  elevatedFiles: boolean;
  agentAccess: AgentPermission;
  /** The kept answer for In-terminal downloads. */
  inTerminalDownloads: InTerminalDownloads;
  proxy?: ProxyFormValues;
  /** Blank follows the global keepalive interval. */
  keepaliveSeconds?: string;
  /** Post-login commands in order; rows with neither a command nor a text to wait for are left out. */
  postLoginCommands: LoginCommandForm[];
  terminalCharset: TerminalCharset;
  terminalBackspace: TerminalBackspace;
  /** The Host's own Terminal colour scheme; absent follows the global one. */
  terminalScheme?: TerminalColorScheme;
  /** Where the File panel opens first; blank is the home directory. */
  defaultDirectory?: string;
  /** Free-text notes; blank keeps none. */
  notes: string;
  /** Where a new Terminal starts: the login directory, the File panel's default directory, or `terminalDirectory`. */
  terminalDirectoryMode: TerminalDirectoryMode;
  /** The start directory when `terminalDirectoryMode` is `path`: absolute, `~` or `~/…`. */
  terminalDirectory: string;
  /** Blank is `xterm-256color`. */
  terminalType: string;
  /** Rows with neither a name nor a value are left out. */
  environment: EnvironmentVariable[];
  terminalDelete: TerminalDelete;
  /** `setting` follows the `optionAsMeta` Terminal setting. */
  altKey: AltKey | "setting";
  /** Idle keepalive on, every `idleKeepaliveSeconds` quiet seconds (checked only while on). */
  idleKeepalive: boolean;
  idleKeepaliveSeconds: string;
  /** Port knocking ports in order, `7001, 7002/udp` (`formatKnockPorts`); blank knocks on none. */
  portKnock: string;
  /** The wait after each knock, in milliseconds (checked only with ports). */
  portKnockDelayMs: string;
}

export const terminalDirectoryModes = ["home", "filePanel", "path"] as const;
export type TerminalDirectoryMode = (typeof terminalDirectoryModes)[number];

/** The free-text fields, validated here. */
type HostInputField = Exclude<
  keyof HostFormValues,
  "jumpHost" | "authType" | "identitiesOnly" | "forwardAgent" | "forwardX11" | "allowLegacyAlgorithms" | "terminalScheme" | "defaultDirectory" |
  "terminalCharset" | "terminalBackspace" | "proxy" | "tags" | "icon" | "color" | "openOnStartup" | "durableTerminal" | "elevatedFiles" | "agentAccess" | "inTerminalDownloads" | "notes" |
  "terminalDirectoryMode" | "terminalDelete" | "altKey" | "idleKeepalive"
>;
/** Error codes; the UI maps them to copy under `hosts.errors.*`. */
export type HostFormError = "required" | "port" | "keepaliveSeconds" | "loginDelay" | "terminalDirectory" | "terminalType" | "environment" | "idleKeepaliveSeconds"
  | "portKnock" | "portKnockDelayMs";
export type HostFormField = HostInputField | ProxyField;
type HostFormErrors = Partial<Record<HostInputField, HostFormError> & Record<ProxyField, ProxyField>>;

export type HostFormResult =
  | { ok: true; draft: HostDraft }
  | { ok: false; errors: HostFormErrors };

export const emptyHostForm: HostFormValues = {
  name: "",
  address: "",
  port: "",
  user: "",
  tags: [],
  jumpHost: "",
  authType: "auto",
  identityFile: "",
  identitiesOnly: false,
  forwardAgent: false,
  forwardX11: false,
  allowLegacyAlgorithms: false,
  openOnStartup: false,
  durableTerminal: false,
  elevatedFiles: false,
  agentAccess: "off",
  inTerminalDownloads: "ask",
  terminalCharset: "utf8",
  terminalBackspace: "del",
  postLoginCommands: [],
  notes: "",
  terminalDirectoryMode: "home",
  terminalDirectory: "",
  terminalType: "",
  environment: [],
  terminalDelete: "vt220",
  altKey: "setting",
  idleKeepalive: false,
  idleKeepaliveSeconds: "300",
  portKnock: "",
  portKnockDelayMs: String(defaultKnockDelayMs),
};

/** The idle keepalive interval's bounds, in seconds (`MIN_IDLE_KEEPALIVE_SECONDS` / `MAX_IDLE_KEEPALIVE_SECONDS`). */
export const minIdleKeepaliveSeconds = 10;
export const maxIdleKeepaliveSeconds = 3600;

/** The most environment variables a Host sends (`MAX_ENVIRONMENT_VARIABLES`). */
export const maxEnvironmentVariables = 32;

/** A start directory a shell can change to: absolute, `~` or `~/…`, one line. */
export function isStartDirectory(path: string): boolean {
  // eslint-disable-next-line no-control-regex
  return (path.startsWith("/") || path === "~" || path.startsWith("~/")) && path.length <= 1024 && !/[\u0000-\u001f\u007f-\u009f]/.test(path);
}

const terminalTypePattern = /^[A-Za-z0-9._+-]{1,64}$/;
const environmentNamePattern = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** The variables as saved, or `null` when a name is not a shell variable name, repeats, or there are too many. */
function parseEnvironment(rows: readonly EnvironmentVariable[]): EnvironmentVariable[] | null {
  const variables: EnvironmentVariable[] = [];
  for (const row of rows) {
    const name = row.name.trim();
    if (!name && !row.value) continue;
    if (!environmentNamePattern.test(name) || row.value.includes("\0") || variables.some((v) => v.name === name)) return null;
    variables.push({ name, value: row.value });
  }
  return variables.length <= maxEnvironmentVariables ? variables : null;
}

/** One post-login command row as typed. */
export interface LoginCommandForm {
  command: string;
  /** Seconds before it is typed; blank is none. */
  delaySeconds: string;
  /** Blank waits for nothing. */
  waitFor: string;
}

export const emptyLoginCommand: LoginCommandForm = { command: "", delaySeconds: "", waitFor: "" };

/** The longest delay the core keeps (`MAX_LOGIN_DELAY_MS`), in seconds. */
export const maxLoginDelaySeconds = 60;

function loginCommandForm(command: LoginCommand): LoginCommandForm {
  return {
    command: command.command,
    delaySeconds: command.delayMs ? String(command.delayMs / 1000) : "",
    waitFor: command.waitFor ?? "",
  };
}

/** The rows as saved, or `null` when a delay is not a number of seconds from 0 to 60. */
function parseLoginCommands(rows: readonly LoginCommandForm[]): LoginCommand[] | null {
  const commands: LoginCommand[] = [];
  for (const row of rows) {
    if (!row.command.trim() && !row.waitFor) continue;
    const delayText = row.delaySeconds.trim();
    const delay = Number(delayText);
    if (delayText && !(/^\d+(\.\d+)?$/.test(delayText) && delay <= maxLoginDelaySeconds)) return null;
    const command: LoginCommand = { command: row.command };
    const delayMs = Math.round(delay * 1000);
    if (delayText && delayMs > 0) command.delayMs = delayMs;
    if (row.waitFor) command.waitFor = row.waitFor;
    commands.push(command);
  }
  return commands;
}

/**
 * The form for editing `host`. What it takes from its Groups (`host.inherited`) is left blank,
 * so saving keeps it inherited.
 */
export function hostFormFrom(host: Host, importedSchemes: readonly ImportedTerminalScheme[] = []): HostFormValues {
  const inherits = (field: HostDefaultField) => host.inherited?.[field] !== undefined;
  const form: HostFormValues = {
    name: host.name,
    address: host.address,
    port: inherits("port") ? "" : String(host.port),
    user: inherits("user") ? "" : host.user,
    tags: inherits("tags") ? [] : host.tags ?? [],
    icon: host.icon,
    color: host.color,
    jumpHost: inherits("jumpHost") ? "" : host.jumpHost ?? "",
    authType: host.auth.type,
    identityFile: host.auth.type === "key" ? host.auth.identityFile : "",
    identitiesOnly: host.identitiesOnly ?? false,
    forwardAgent: host.forwardAgent ?? false,
    forwardX11: host.forwardX11 ?? false,
    allowLegacyAlgorithms: host.allowLegacyAlgorithms ?? false,
    openOnStartup: host.openOnStartup ?? false,
    durableTerminal: host.durableTerminal ?? false,
    elevatedFiles: host.elevatedFiles ?? false,
    agentAccess: host.agentAccess ?? "off",
    inTerminalDownloads: host.inTerminalDownloads ?? "ask",
    terminalCharset: host.terminalCharset ?? emptyHostForm.terminalCharset,
    terminalBackspace: host.terminalBackspace ?? emptyHostForm.terminalBackspace,
    postLoginCommands: (host.postLoginCommands ?? []).map(loginCommandForm),
    notes: host.notes ?? "",
    terminalDirectoryMode: host.terminalDirectory?.type === "filePanel" ? "filePanel" : host.terminalDirectory ? "path" : "home",
    terminalDirectory: host.terminalDirectory?.type === "path" ? host.terminalDirectory.path : "",
    terminalType: host.terminalType ?? "",
    environment: (host.environment ?? []).map((variable) => ({ ...variable })),
    terminalDelete: host.terminalDelete ?? emptyHostForm.terminalDelete,
    altKey: host.altKey ?? emptyHostForm.altKey,
    idleKeepalive: host.idleKeepaliveSeconds !== undefined,
    idleKeepaliveSeconds: host.idleKeepaliveSeconds !== undefined ? String(host.idleKeepaliveSeconds) : emptyHostForm.idleKeepaliveSeconds,
    portKnock: host.portKnock ? formatKnockPorts(host.portKnock.ports) : "",
    portKnockDelayMs: host.portKnock ? String(host.portKnock.delayMs) : emptyHostForm.portKnockDelayMs,
  };
  if (host.proxy && !inherits("proxy")) form.proxy = proxyFormFrom(host.proxy);
  if (!inherits("terminalScheme") && isTerminalColorScheme(host.terminalScheme, importedSchemes)) {
    form.terminalScheme = host.terminalScheme;
  }
  if (host.defaultDirectory) form.defaultDirectory = host.defaultDirectory;
  if (host.keepaliveSeconds !== undefined && !inherits("keepaliveSeconds")) form.keepaliveSeconds = String(host.keepaliveSeconds);
  return form;
}

/**
 * Validates the form. A blank port is left to the Host's Groups (else 22), and so is a blank
 * user when `inherits.user` says a Group gives one. The backend checks Jump host loops.
 */
export function parseHostForm(
  values: HostFormValues,
  purpose: "save" | "test" = "save",
  inherits: { user?: boolean } = {},
): HostFormResult {
  const errors: HostFormErrors = {};
  const name = values.name.trim();
  const address = values.address.trim();
  const user = values.user.trim();
  const portText = values.port.trim();
  const identityFile = values.identityFile.trim();
  const keepaliveText = values.keepaliveSeconds?.trim() ?? "";
  const keepaliveSeconds = Number(keepaliveText);

  if (purpose === "save" && !name) errors.name = "required";
  if (!address) errors.address = "required";
  if (!user && !inherits.user) errors.user = "required";
  const port = /^\d+$/.test(portText) ? Number(portText) : NaN;
  if (portText && !(port >= 1 && port <= 65535)) errors.port = "port";
  if (values.authType === "key" && !identityFile) errors.identityFile = "required";
  if (keepaliveText && (!/^\d+$/.test(keepaliveText) || keepaliveSeconds > 0xffff_ffff)) {
    errors.keepaliveSeconds = "keepaliveSeconds";
  }
  const postLoginCommands = parseLoginCommands(values.postLoginCommands);
  if (!postLoginCommands) errors.postLoginCommands = "loginDelay";
  const terminalDirectory = values.terminalDirectory.trim();
  if (values.terminalDirectoryMode === "path" && !isStartDirectory(terminalDirectory)) errors.terminalDirectory = "terminalDirectory";
  const terminalType = values.terminalType.trim();
  if (terminalType && !terminalTypePattern.test(terminalType)) errors.terminalType = "terminalType";
  const environment = parseEnvironment(values.environment);
  if (!environment) errors.environment = "environment";
  const idleKeepaliveText = values.idleKeepaliveSeconds.trim();
  const idleKeepaliveSeconds = Number(idleKeepaliveText);
  if (values.idleKeepalive && (!/^\d+$/.test(idleKeepaliveText)
    || idleKeepaliveSeconds < minIdleKeepaliveSeconds || idleKeepaliveSeconds > maxIdleKeepaliveSeconds)) {
    errors.idleKeepaliveSeconds = "idleKeepaliveSeconds";
  }
  const knockPorts = parseKnockPorts(values.portKnock);
  if (!knockPorts) errors.portKnock = "portKnock";
  const knockDelayText = values.portKnockDelayMs.trim();
  const knockDelayMs = Number(knockDelayText);
  if (knockPorts && knockPorts.length > 0 && (!/^\d+$/.test(knockDelayText) || knockDelayMs > maxKnockDelayMs)) {
    errors.portKnockDelayMs = "portKnockDelayMs";
  }

  const proxy = parseProxyForm(purpose === "test" && values.jumpHost ? undefined : values.proxy);
  if (!proxy.ok) return { ok: false, errors: { ...errors, ...proxy.errors } };
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  const jumpHost = values.jumpHost || null;
  const auth: HostAuth = values.authType === "key" ? { type: "key", identityFile } : { type: values.authType };
  const draft: HostDraft = {
    name: name || address, address, ...(portText ? { port } : {}), user, auth, jumpHost,
    identitiesOnly: values.identitiesOnly,
    forwardAgent: values.forwardAgent,
    allowLegacyAlgorithms: values.allowLegacyAlgorithms,
    openOnStartup: values.openOnStartup,
  };
  if (values.agentAccess !== "off") draft.agentAccess = values.agentAccess;
  if (values.forwardX11) draft.forwardX11 = true;
  if (values.durableTerminal) draft.durableTerminal = true;
  if (values.elevatedFiles) draft.elevatedFiles = true;
  if (values.inTerminalDownloads !== "ask") draft.inTerminalDownloads = values.inTerminalDownloads;
  if (values.tags.length > 0) draft.tags = values.tags;
  if (values.icon) draft.icon = values.icon;
  if (values.color) draft.color = values.color;
  if (proxy.proxy.mode !== "inherit") draft.proxy = proxy.proxy;
  if (values.terminalScheme) draft.terminalScheme = values.terminalScheme;
  if (keepaliveText) draft.keepaliveSeconds = keepaliveSeconds;
  if (postLoginCommands && postLoginCommands.length > 0) draft.postLoginCommands = postLoginCommands;
  if (values.terminalCharset !== emptyHostForm.terminalCharset) draft.terminalCharset = values.terminalCharset;
  if (values.terminalBackspace !== emptyHostForm.terminalBackspace) draft.terminalBackspace = values.terminalBackspace;
  const defaultDirectory = values.defaultDirectory?.trim();
  if (defaultDirectory) draft.defaultDirectory = defaultDirectory;
  const notes = values.notes.trim();
  if (notes) draft.notes = notes;
  if (values.terminalDirectoryMode === "filePanel") draft.terminalDirectory = { type: "filePanel" };
  if (values.terminalDirectoryMode === "path") draft.terminalDirectory = { type: "path", path: terminalDirectory };
  if (terminalType) draft.terminalType = terminalType;
  if (environment && environment.length > 0) draft.environment = environment;
  if (values.terminalDelete !== emptyHostForm.terminalDelete) draft.terminalDelete = values.terminalDelete;
  if (values.altKey !== "setting") draft.altKey = values.altKey;
  if (values.idleKeepalive) draft.idleKeepaliveSeconds = idleKeepaliveSeconds;
  if (knockPorts && knockPorts.length > 0) draft.portKnock = { ports: knockPorts, delayMs: knockDelayMs };
  return { ok: true, draft };
}

/** Where the Host editor opens: `"key"` picks key sign-in with only that key offered, at the key file (a connect error's "Choose a key"). */
export type HostEditorFocus = "key";
