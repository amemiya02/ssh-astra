import { emptyHostForm, type HostFormValues } from "@/features/hosts/hostForm";
import type { ForwardDraft, ForwardKind } from "@/lib/ipc/forwards";
import { isTemporaryHost, type Host, type QuickConnectTarget } from "@/lib/ipc/hosts";
import type { SshLinkTarget } from "@/lib/ipc/launches";
import { parseQuickConnect } from "./quick-connect";

/**
 * A pasted `ssh` command line. Pure: `parseSshCommand` reads the words the way OpenSSH does
 * (options before and after the destination, then the remote command); `sshCommandHost` turns
 * them into a Host draft against the saved Hosts. Nothing is ever run from the text: a remote
 * command, ProxyCommand and every other option the Host cannot hold land in `unsupported`.
 */
export interface SshCommand {
  destination: { kind: "plain"; target: QuickConnectTarget } | { kind: "link"; link: string };
  /** `-o HostName`: the destination is then only the Host's name. */
  hostName?: string;
  user?: string;
  port?: number;
  identityFile?: string;
  identitiesOnly?: boolean;
  forwardAgent?: boolean;
  /** Trusted X11 forwarding (`-Y`); untrusted (`-X` alone) is unsupported. */
  forwardX11?: boolean;
  /** One Jump host as written (`-J`, `ProxyJump`); several hops are unsupported. */
  jump?: string;
  keepaliveSeconds?: number;
  allowLegacyAlgorithms?: boolean;
  forwards: ForwardDraft[];
  /** Everything left out, as written, once each. */
  unsupported: string[];
}

/** What a pasted command gives: a Host draft, and whether Quick connect can open it as it is. */
export interface SshCommandHost {
  target: QuickConnectTarget;
  form: HostFormValues;
  forwards: ForwardDraft[];
  unsupported: string[];
  /** The Jump host as written when it names no single saved Host. */
  unmatchedJump?: string;
  /** Nothing beyond user, address and port: Quick connect opens it without a saved Host. */
  quick: boolean;
}

const commandStart = /^\s*(?:\$\s+)?(?:\S*[/\\])?ssh(?:\.exe)?\s+\S/i;

export function isSshCommand(text: string): boolean {
  return commandStart.test(text);
}

export function isSshLink(text: string): boolean {
  return /^ssh:\/\//i.test(text.trim());
}

/** The options that take an argument (OpenSSH's `ssh(1)`); every other letter stands alone. */
const valueFlags = new Set("BbcDEeFIiJLlmOoPpQRSWw");

export function parseSshCommand(text: string): SshCommand | undefined {
  if (!isSshCommand(text)) return;
  const words = shellWords(text.trim().replace(/^\$\s+/, ""));
  if (!words) return;
  const command: Draft & { destination?: SshCommand["destination"] } = { forwards: [], unsupported: [] };
  const unsupported = new Set<string>();
  let rest: string[] = [];
  let optionsEnded = false;

  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    if (!optionsEnded && word === "--") {
      optionsEnded = true;
      continue;
    }
    if (optionsEnded || !word.startsWith("-") || word === "-") {
      if (command.destination) {
        rest = words.slice(i);
        break;
      }
      const destination = readDestination(word);
      if (!destination) return;
      command.destination = destination;
      continue;
    }
    for (let j = 1; j < word.length; j++) {
      const flag = word[j]!;
      if (valueFlags.has(flag)) {
        let value = word.slice(j + 1);
        if (!value) {
          value = words[++i] ?? "";
          if (i >= words.length) return;
        }
        if (!applyFlag(command, flag, value, unsupported)) return;
        break;
      }
      // As in ssh, -A / -a set it outright; -o only fills what is still unset.
      if (flag === "A") command.forwardAgent = true;
      else if (flag === "a") command.forwardAgent = false;
      else if (flag === "x") command.x11 = { on: false, written: "-x" };
      else if (flag === "X" || flag === "Y") {
        command.x11 = { on: true, written: "-" + flag };
        if (flag === "Y") command.x11Trusted = true;
      }
      // A Terminal always has a PTY, so -t is what happens anyway.
      else if (flag !== "t") unsupported.add("-" + flag);
    }
  }

  if (!command.destination) return;
  if (rest.length) unsupported.add(rest.join(" "));
  const { x11, x11Trusted, destination, ...read } = command;
  if (x11?.on && !x11Trusted) unsupported.add(x11.written);
  return { ...read, ...(x11 ? { forwardX11: x11.on && x11Trusted === true } : {}), destination, unsupported: [...unsupported] };
}

function readDestination(word: string): SshCommand["destination"] | undefined {
  if (isSshLink(word)) return { kind: "link", link: word };
  const target = parseQuickConnect(word);
  // ssh takes no `:port` or brackets in a destination; a bare IPv6 address is fine.
  const endpoint = word.slice(word.indexOf("@") + 1);
  if (!target || endpoint.startsWith("[") || (endpoint.includes(":") && !target.address.includes(":"))) return;
  return { kind: "plain", target };
}

type Draft = Omit<SshCommand, "destination" | "forwardX11"> & {
  /** Whether X11 is forwarded, and what said so; only `x11Trusted` makes it what a Host does. */
  x11?: { on: boolean; written: string };
  x11Trusted?: boolean;
};

/** Applies `-<flag> value`; false when the value is not valid for ssh at all. */
function applyFlag(command: Draft, flag: string, value: string, unsupported: Set<string>): boolean {
  switch (flag) {
    case "p": {
      const port = readPort(value);
      if (port === undefined) return false;
      command.port ??= port;
      return true;
    }
    case "l":
      if (!validUser(value)) return false;
      command.user ??= value;
      return true;
    case "i":
      if (command.identityFile === undefined) command.identityFile = value;
      else unsupported.add("-i " + value);
      return true;
    case "J":
      readJump(command, value, "-J " + value, unsupported);
      return true;
    case "L":
    case "R":
    case "D": {
      const forward = readForward(flag, value);
      if (forward) command.forwards.push({ label: "", autoStart: true, ...forward });
      else unsupported.add(`-${flag} ${value}`);
      return true;
    }
    case "o":
      return applyOption(command, value, unsupported);
    default:
      unsupported.add(`-${flag} ${value}`);
      return true;
  }
}

function applyOption(command: Draft, text: string, unsupported: Set<string>): boolean {
  const match = /^\s*([A-Za-z][A-Za-z0-9]*)\s*(?:=\s*|\s+)(.*?)\s*$/.exec(text);
  if (!match || !match[2]) return false;
  const [, key, value] = match as unknown as [string, string, string];
  const written = `-o ${key}=${value}`;
  const flag = (yes: boolean | undefined) => yes === undefined ? (unsupported.add(written), undefined) : yes;
  switch (key.toLowerCase()) {
    case "user":
      if (!validUser(value)) return false;
      command.user ??= value;
      break;
    case "port": {
      const port = readPort(value);
      if (port === undefined) return false;
      command.port ??= port;
      break;
    }
    case "hostname":
      if (!parseQuickConnect(value) || value.includes("@")) return false;
      command.hostName ??= value;
      break;
    case "identityfile":
      if (command.identityFile === undefined) command.identityFile = value;
      else unsupported.add(written);
      break;
    case "identitiesonly":
      command.identitiesOnly ??= flag(yesNo(value));
      break;
    case "forwardagent":
      command.forwardAgent ??= flag(yesNo(value));
      break;
    case "forwardx11": {
      const on = flag(yesNo(value));
      if (on !== undefined) command.x11 ??= { on, written };
      break;
    }
    case "forwardx11trusted":
      command.x11Trusted ??= flag(yesNo(value));
      break;
    case "proxyjump":
      readJump(command, value, written, unsupported);
      break;
    case "serveraliveinterval":
      if (/^\d{1,9}$/.test(value)) command.keepaliveSeconds ??= Number(value);
      else unsupported.add(written);
      break;
    case "hostkeyalgorithms":
    case "pubkeyacceptedalgorithms":
    case "pubkeyacceptedkeytypes":
      // Only adding the old RSA / DSA signatures is what the Host's legacy switch does.
      if (/^\+(?:ssh-(?:rsa|dss)(?:-cert-v01@openssh\.com)?,?)+$/i.test(value)) command.allowLegacyAlgorithms = true;
      else unsupported.add(written);
      break;
    case "localforward":
    case "remoteforward":
    case "dynamicforward": {
      const type = key[0]!.toUpperCase() as "L" | "R" | "D";
      const forward = readForward(type, value.replace(/\s+/, ":"));
      if (forward) command.forwards.push({ label: "", autoStart: true, ...forward });
      else unsupported.add(written);
      break;
    }
    default:
      unsupported.add(written);
  }
  return true;
}

function readJump(command: Draft, value: string, written: string, unsupported: Set<string>) {
  if (command.jump !== undefined) return;
  if (value.toLowerCase() === "none") command.jump = "";
  else if (value.includes(",")) {
    command.jump = "";
    unsupported.add(written);
  } else command.jump = value;
}

function yesNo(value: string): boolean | undefined {
  const word = value.toLowerCase();
  if (word === "yes" || word === "true") return true;
  if (word === "no" || word === "false") return false;
}

function validUser(user: string): boolean {
  return /^[\p{L}\p{N}_.\\-]+$/u.test(user) && !user.startsWith("-");
}

function readPort(text: string, allowZero = false): number | undefined {
  if (!/^\d{1,5}$/.test(text)) return;
  const port = Number(text);
  return port <= 65535 && (port > 0 || allowZero) ? port : undefined;
}

/** `-L [bind:]port:host:hostport`, `-R [bind:]port:host:hostport`, `-D [bind:]port`; no sockets. */
function readForward(flag: "L" | "R" | "D", spec: string): ForwardKind | undefined {
  const parts = splitForward(spec);
  if (!parts || parts.some((part, i) => part.includes("/") || (part === "" && i > 0))) return;
  if (flag === "D") {
    if (parts.length > 2) return;
    const [bindAddress, portText] = parts.length === 2 ? parts : ["", parts[0]!];
    const bindPort = readPort(portText!);
    return bindPort === undefined ? undefined : { type: "dynamic", bindAddress: bindAddress!, bindPort };
  }
  if (parts.length !== 3 && parts.length !== 4) return;
  const [bindAddress, portText, host, hostPortText] = parts.length === 4 ? parts : ["", ...parts];
  // OpenSSH lets only the server pick a port (-R 0); -L and -D need a real one.
  const bindPort = readPort(portText!, flag === "R");
  const hostPort = readPort(hostPortText!);
  if (bindPort === undefined || hostPort === undefined || !host) return;
  return flag === "L"
    ? { type: "local", bindAddress: bindAddress!, bindPort, remoteHost: host, remotePort: hostPort }
    : { type: "remote", bindAddress: bindAddress!, bindPort, localHost: host, localPort: hostPort };
}

/** Splits on colons outside `[...]`, dropping the brackets. */
function splitForward(spec: string): string[] | undefined {
  const parts: string[] = [];
  let current = "";
  let bracket = false;
  for (const char of spec) {
    if (char === "[" && !bracket && current === "") bracket = true;
    else if (char === "]" && bracket) bracket = false;
    else if (char === ":" && !bracket) {
      parts.push(current);
      current = "";
    } else current += char;
  }
  if (bracket) return;
  parts.push(current);
  return parts;
}

/** POSIX shell words: quotes, backslashes and line continuations; undefined if a quote is open. */
export function shellWords(text: string): string[] | undefined {
  const words: string[] = [];
  let word = "";
  let started = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return;
      word += text.slice(i + 1, end);
      started = true;
      i = end;
    } else if (char === '"') {
      started = true;
      for (i++; ; i++) {
        if (i >= text.length) return;
        const inner = text[i]!;
        if (inner === '"') break;
        if (inner === "\\" && i + 1 < text.length && '"\\$`\n'.includes(text[i + 1]!)) {
          i++;
          if (text[i] !== "\n") word += text[i];
        } else word += inner;
      }
    } else if (char === "\\") {
      i++;
      if (i < text.length && text[i] !== "\n") {
        word += text[i];
        started = true;
      }
    } else if (/\s/.test(char)) {
      if (started) words.push(word);
      word = "";
      started = false;
    } else {
      word += char;
      started = true;
    }
  }
  if (started) words.push(word);
  return words;
}

/**
 * The Host draft for `command`. An `ssh://` destination needs the link parser's answer in
 * `link` (`parseSshLink`); without one there is no draft. The Jump host is matched to one saved
 * Host by name, else by address (with its user and port when written).
 */
export function sshCommandHost(command: SshCommand, hosts: readonly Host[], link?: SshLinkTarget | null): SshCommandHost | undefined {
  let destination: QuickConnectTarget;
  if (command.destination.kind === "link") {
    if (!link) return;
    destination = link;
  } else destination = command.destination.target;

  const user = destination.user ?? command.user;
  const port = command.port ?? destination.port;
  const address = command.hostName ?? destination.address;
  const target: QuickConnectTarget = { address, port, ...(user === undefined ? {} : { user }) };

  const jump = command.jump || undefined;
  const jumpHost = jump === undefined ? undefined : matchJumpHost(hosts, jump);
  const form: HostFormValues = {
    ...emptyHostForm,
    name: command.hostName ? destination.address : address,
    address,
    port: command.port !== undefined || port !== 22 ? String(port) : "",
    user: user ?? "",
    jumpHost: jumpHost?.id ?? "",
    authType: command.identityFile ? "key" : "auto",
    identityFile: command.identityFile ?? "",
    identitiesOnly: command.identitiesOnly ?? false,
    forwardAgent: command.forwardAgent ?? false,
    forwardX11: command.forwardX11 ?? false,
    allowLegacyAlgorithms: command.allowLegacyAlgorithms ?? false,
    ...(command.keepaliveSeconds === undefined ? {} : { keepaliveSeconds: String(command.keepaliveSeconds) }),
  };
  const quick = !command.identityFile && jump === undefined && command.forwards.length === 0 &&
    !form.identitiesOnly && !form.forwardAgent && !form.forwardX11 && !form.allowLegacyAlgorithms && command.keepaliveSeconds === undefined;
  return {
    target,
    form,
    forwards: command.forwards,
    unsupported: command.unsupported,
    ...(jump !== undefined && !jumpHost ? { unmatchedJump: jump } : {}),
    quick,
  };
}

/** The one saved Host a Jump host as written names, by name and then by address. */
export function matchJumpHost(hosts: readonly Host[], written: string): Host | undefined {
  const candidates = hosts.filter((host) => !isTemporaryHost(host));
  const named = candidates.filter((host) => host.name.toLowerCase() === written.toLowerCase());
  if (named.length) return named.length === 1 ? named[0] : undefined;
  const hop = parseQuickConnect(written);
  if (!hop) return;
  const matches = candidates.filter((host) => host.address.toLowerCase() === hop.address.toLowerCase() &&
    host.port === hop.port && (hop.user === undefined || host.user === hop.user));
  return matches.length === 1 ? matches[0] : undefined;
}
