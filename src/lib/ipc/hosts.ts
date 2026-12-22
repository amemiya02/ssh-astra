import { Channel, invoke } from "@tauri-apps/api/core";
import type { AnsiHue } from "@/theme/monogram-ink";
import type { PortForward } from "./forwards";

/** Mirrors `sshastra_core::hosts::HostId`. */
export type HostId = string;

/** Mirrors `sshastra_core::hosts::GroupId`. */
export type GroupId = string;

/** Stable ids shared with `sshastra_core::hosts::HostIcon`. */
export const hostIcons = [
  "linux", "ubuntu", "archLinux", "alpineLinux", "linuxMint", "nixos", "freebsd", "macos",
  "server", "database", "cloud", "router",
] as const;
export type HostIcon = (typeof hostIcons)[number];

export type DetectedOs = Extract<HostIcon,
  "linux" | "ubuntu" | "archLinux" | "alpineLinux" | "linuxMint" | "nixos" | "freebsd" | "macos"
> | "debian" | "unknown";

/**
 * Mirrors `sshastra_core::hosts::HostAuth`. The server's allowed methods
 * determine whether a connect tries ssh-agent, then the default or specified
 * key files, then password and keyboard-interactive.
 */
export type HostAuth = { type: "auto" } | { type: "password" } | { type: "key"; identityFile: string };

export const agentPermissions = ["off", "read", "approval"] as const;
export type AgentPermission = (typeof agentPermissions)[number];

export type TerminalCharset = "utf8" | "gbk" | "big5" | "latin1";
export type TerminalBackspace = "del" | "ctrlH";
/** What the Delete key sends: `ESC [ 3 ~` (`vt220`) or DEL. */
export type TerminalDelete = "vt220" | "del";
/** How the Alt (Option) key types: as Meta (Escape first) or its alternate characters. */
export type AltKey = "meta" | "characters";

/** Where a new Terminal's shell starts (`sshastra_core::hosts::TerminalDirectory`). */
export type TerminalDirectory = { type: "filePanel" } | { type: "path"; path: string };

/** One environment variable sent before the shell starts (`sshastra_core::hosts::EnvironmentVariable`). */
export interface EnvironmentVariable {
  name: string;
  value: string;
}

export type ProxyKind = "socks5" | "httpConnect";

export interface ProxyConfig {
  kind: ProxyKind;
  address: string;
  port: number;
  username?: string;
}

export type HostProxy =
  | { mode: "inherit" | "direct" }
  | { mode: "override"; config: ProxyConfig }
  | { mode: "proxyCommand"; config: string };

/** A Host's editable fields (`sshastra_core::hosts::HostDraft`). */
export interface HostDraft {
  name: string;
  address: string;
  /** Absent (or 0) leaves the port to the Host's Groups, else 22. */
  port?: number;
  /** Empty leaves the user to the Host's Groups. */
  user: string;
  auth: HostAuth;
  /** Organisational labels. An absent list is empty. */
  tags?: string[];
  /** User-selected icon. An absent value uses the automatic icon. */
  icon?: HostIcon;
  /** User-selected ANSI hue. An absent value uses the automatic hue. */
  color?: AnsiHue;
  /** With a selected key, restrict ssh-agent to its matching identity. */
  identitiesOnly?: boolean;
  /** Allow the remote host to use the local SSH agent during a Connection. */
  forwardAgent?: boolean;
  /** Show the windows of X11 programs in this Host's Terminals on this computer (trusted, `ssh -Y`). Off when absent. */
  forwardX11?: boolean;
  /** Offer legacy SSH algorithms as fallbacks. Off when absent. */
  allowLegacyAlgorithms?: boolean;
  /** Open a Terminal on this saved Host when the app starts. Off when absent. */
  openOnStartup?: boolean;
  /** Local Agent access for this saved Host. Off when absent. */
  agentAccess?: AgentPermission;
  /** Outbound proxy choice when this Host is the first hop. */
  proxy?: HostProxy;
  /** Seconds between keepalives; absent follows the global setting, 0 turns them off. */
  keepaliveSeconds?: number;
  /** Commands typed into each new Terminal shell once it is ready, in order; absent is none. */
  postLoginCommands?: LoginCommand[];
  /** Character set for Terminal input and output; absent uses UTF-8. */
  terminalCharset?: TerminalCharset;
  /** Byte sent by the Terminal's Backspace key; absent uses DEL. */
  terminalBackspace?: TerminalBackspace;
  /** The Jump host this Host is reached through, or `null` to connect directly. */
  jumpHost: HostId | null;
  /** This Host's Terminal colour scheme id, overriding the global one; absent follows it. */
  terminalScheme?: string | null;
  /** Where a File panel on this Host opens the first time (`~/x` allowed); absent is home. */
  defaultDirectory?: string | null;
  /** New Terminals run under the helper in `~/.sshastra` on the Host (ADR 0004). Off when absent. */
  durableTerminal?: boolean;
  /** The answer kept for files a program on the Host offers through the Terminal (`tsz`); absent asks. */
  inTerminalDownloads?: InTerminalDownloads;
  /** The user's free-text notes, searched with the Host list; absent is none. Privacy mode hides them in lists. */
  notes?: string;
  /** File panels open with Elevated file access: the Host's sftp-server under `sudo` (ADR 0005). Off when absent. */
  elevatedFiles?: boolean;
  /** Where a new Terminal's shell starts, before the post-login commands; absent is the login directory. */
  terminalDirectory?: TerminalDirectory;
  /** The shell's `TERM`; absent is `xterm-256color`. */
  terminalType?: string;
  /** Sent as SSH environment requests; the server may refuse any (listed in Connection details). */
  environment?: EnvironmentVariable[];
  /** What the Delete key sends; absent is `vt220`. */
  terminalDelete?: TerminalDelete;
  /** How the Alt (Option) key types; absent follows the `optionAsMeta` setting (macOS only). */
  altKey?: AltKey;
  /**
   * Idle keepalive: an invisible empty line typed at an idle empty prompt after this many quiet seconds
   * (`minIdleKeepaliveSeconds`–`maxIdleKeepaliveSeconds`), so the shell's own idle timeout does not end it.
   * Needs Shell integration. Off when absent.
   */
  idleKeepaliveSeconds?: number;
  /**
   * Ports knocked on, in order, before this computer opens the SSH connection (only when it dials the
   * Host itself: the first hop, without a proxy). Absent knocks on none.
   */
  portKnock?: PortKnock;
}

/** A port knocking sequence (core `hosts::PortKnock`): the wait `delayMs` follows every knock. */
export interface PortKnock {
  ports: KnockPort[];
  delayMs: number;
}

/** One knock: a TCP connection attempt or one UDP datagram. */
export interface KnockPort {
  port: number;
  protocol: "tcp" | "udp";
}

/**
 * One post-login command (`sshastra_core::terminal::LoginCommand`): typed with Enter after waiting
 * `delayMs` since the one before (or the shell's startup), then, if set, until the output since
 * then shows `waitFor` (at most 30 s; a text that never shows stops the rest).
 */
export interface LoginCommand {
  command: string;
  delayMs?: number;
  waitFor?: string;
}

/** What happens when a program on a Host offers files through the Terminal (`sshastra_core::hosts::InTerminalDownloads`). */
export const inTerminalDownloadAnswers = ["ask", "accept", "decline"] as const;
export type InTerminalDownloads = (typeof inTerminalDownloadAnswers)[number];

/** A saved remote folder (`sshastra_core::hosts::Bookmark`). */
export interface Bookmark {
  path: string;
  name?: string;
}

/** The Host fields a Group can give its Hosts (`sshastra_core::hosts::HostDefault`). */
export const hostDefaultFields = ["user", "port", "jumpHost", "proxy", "keepaliveSeconds", "terminalScheme", "tags"] as const;
export type HostDefaultField = (typeof hostDefaultFields)[number];

/**
 * What a Group gives the Hosts inside it, at any depth, that leave a field unset
 * (`sshastra_core::hosts::GroupDefaults`). The nearest Group setting a field wins.
 */
export interface GroupDefaults {
  user?: string;
  port?: number;
  jumpHost?: HostId;
  /** Absent or `inherit` leaves it to an outer Group or the global setting. */
  proxy?: HostProxy;
  keepaliveSeconds?: number;
  terminalScheme?: string;
  tags?: string[];
}

/**
 * A saved Host as the app sees it (`sshastra_core::hosts::ResolvedHost`): the
 * values it leaves unset are filled in from its Groups, and `inherited` names
 * where each came from.
 */
export interface Host extends HostDraft {
  id: HostId;
  port: number;
  /** The fields taken from a Group (its id), or from the built-in default (`null`, the port only). */
  inherited?: Partial<Record<HostDefaultField, GroupId | null>>;
  /** Absent until detection has finished for this Host. */
  detectedOs?: DetectedOs;
  /** The Group the Host sits in; null is the top level. Changed only by moving it. */
  groupId: GroupId | null;
  /** Port forward rules, in the order added. Changed only through `saveForward` / `deleteForward`. */
  forwards: PortForward[];
  /** Bookmarks in the order added. Changed only through the Bookmark commands. */
  bookmarks?: Bookmark[];
  /** Local link to a Host alias from the user's OpenSSH config. */
  openSshSource?: { alias: string; missing?: boolean };
}

/** The address parsed from Home or the command palette. The app supplies the local user. */
export interface QuickConnectTarget {
  address: string;
  port: number;
  user?: string;
}

export interface TemporaryHost extends Host {
  temporary: true;
}

export function isTemporaryHost(host: Host): host is TemporaryHost {
  return "temporary" in host && host.temporary === true;
}

export async function createTemporaryHost(target: QuickConnectTarget): Promise<TemporaryHost> {
  const host = await invoke<Host>("temporary_host_create", { target });
  return { ...host, temporary: true };
}

export function forgetTemporaryHost(hostId: HostId): Promise<void> {
  return invoke("temporary_host_forget", { hostId });
}

/** Persists the Temporary Host under the id of its live Connection. */
export function saveTemporaryHost(hostId: HostId, draft: HostDraft): Promise<Host> {
  return invoke<Host>("temporary_host_save", { hostId, draft });
}

/** A folder in the Host list (`sshastra_core::hosts::Group`). */
export interface Group {
  id: GroupId;
  name: string;
  /** null is the top level. */
  parentId: GroupId | null;
  /** Absent: the Group gives its Hosts nothing. */
  defaults?: GroupDefaults;
}

/** Every Group and Host; siblings are in display order (`sshastra_core::hosts::HostTree`). */
export interface HostTree {
  groups: Group[];
  hosts: Host[];
  shared?: true;
}

export interface HostOsChange {
  hostId: HostId;
  detectedOs: DetectedOs | null;
}

export type HostTreeChange = HostOsChange | { tree: HostTree };

export function loadHostTree(onChange?: (event: HostTreeChange) => void): Promise<HostTree> {
  if (!onChange) return invoke<HostTree>("host_tree");
  let channel: Channel<HostTreeChange>;
  try {
    channel = new Channel(onChange);
  } catch {
    return Promise.resolve({ groups: [], hosts: [] });
  }
  return invoke<HostTree>("host_tree_watch", { onChange: channel });
}

/** Why a Terminal asked to be durable ran as an ordinary one (`sshastra_core::ssh::durable::DurableUnavailable`). */
export type DurableUnavailable =
  | { kind: "notIncluded" }
  | { kind: "unsupportedSystem"; system: string }
  | { kind: "homeTooLong"; home: string }
  | { kind: "helperChanged" }
  | { kind: "failed"; reason: string };

export interface DurableSupport {
  /** This build carries the helper. */
  included: boolean;
  /** Why the last Terminal asked to be durable on this Host was not, during this run of the app. */
  unavailable: DurableUnavailable | null;
}

export function durableTerminalSupport(hostId?: HostId): Promise<DurableSupport> {
  return invoke("durable_terminal_support", { hostId: hostId ?? null });
}

export function redetectHostOs(id: HostId): Promise<void> {
  return invoke("host_redetect_os", { id });
}

/** Adds a Host as the last one in `groupId` (absent: the top level), or replaces the Host with `id`. */
export function saveHost(draft: HostDraft, id?: HostId, groupId?: GroupId | null): Promise<Host> {
  return invoke<Host>("host_save", { id: id ?? null, draft, groupId: groupId ?? null });
}

/** Replaces a Group's defaults for the Hosts inside it; returns the saved tree. */
export function setGroupDefaults(id: GroupId, defaults: GroupDefaults): Promise<HostTree> {
  return invoke<HostTree>("group_set_defaults", { id, defaults });
}

export function addBookmark(hostId: HostId, path: string): Promise<Bookmark> {
  return invoke("host_bookmark_add", { hostId, path });
}

export function renameBookmark(hostId: HostId, path: string, name: string): Promise<Bookmark> {
  return invoke("host_bookmark_rename", { hostId, path, name });
}

export function deleteBookmark(hostId: HostId, path: string): Promise<void> {
  return invoke("host_bookmark_delete", { hostId, path });
}

export function deleteHost(id: HostId): Promise<void> {
  return invoke("host_delete", { id });
}

export type HostBatchEdit =
  | { kind: "move"; groupId: GroupId | null }
  | { kind: "tag"; change: "add" | "remove"; tag: string }
  | { kind: "delete" };

/** Commits an edit to all selected Hosts and returns the saved tree. */
export function editHosts(ids: readonly HostId[], edit: HostBatchEdit): Promise<HostTree> {
  switch (edit.kind) {
    case "move":
      return invoke("hosts_batch_move", { ids, groupId: edit.groupId });
    case "tag":
      return invoke("hosts_batch_tag", { ids, change: edit.change, tag: edit.tag });
    case "delete":
      return invoke("hosts_batch_delete", { ids });
  }
}

/** Offers legacy algorithms to saved Host `id` from its next connect (the `noCommonAlgorithm` fix). */
export function allowLegacyAlgorithms(id: HostId): Promise<Host> {
  return invoke<Host>("host_allow_legacy_algorithms", { id });
}

/** Saves a copy of a Host as `name`, right after the original in its Group. */
export function duplicateHost(id: HostId, name: string): Promise<Host> {
  return invoke<Host>("host_duplicate", { id, name });
}

/** Moves a Host into `groupId` (null: top level) as its `index`-th Host. */
export function moveHost(id: HostId, groupId: GroupId | null, index: number): Promise<HostTree> {
  return invoke<HostTree>("host_move", { id, groupId, index });
}

/** Adds a Group at the end of `parentId` (null: top level). */
export function createGroup(name: string, parentId: GroupId | null): Promise<Group> {
  return invoke<Group>("group_create", { name, parentId });
}

export function renameGroup(id: GroupId, name: string): Promise<Group> {
  return invoke<Group>("group_rename", { id, name });
}

/** Deletes a Group; its Hosts and Groups move up into its parent. */
export function deleteGroup(id: GroupId): Promise<HostTree> {
  return invoke<HostTree>("group_delete", { id });
}

/** Moves a Group under `parentId` (null: top level) as its `index`-th Group. */
export function moveGroup(id: GroupId, parentId: GroupId | null, index: number): Promise<HostTree> {
  return invoke<HostTree>("group_move", { id, parentId, index });
}

/** Why an entry was left out (`sshastra_core::host_import::ImportProblem`). */
export type ImportProblem =
  | { kind: "invalidValue"; directive: string; value: string }
  | { kind: "unsupported"; directive: string }
  | { kind: "untrustedX11Forwarding" }
  | { kind: "includeFailed"; reason: string }
  | { kind: "jumpChainConflict"; hop: string }
  | { kind: "jumpHostLoop" }
  | { kind: "jumpHostUnavailable"; hop: string }
  | { kind: "csvHeaders" | "csvInvalidPort" | "csvInvalidGroup" | "csvMalformedRecord" }
  | { kind: "csvMissingField"; field: string }
  | { kind: "puttyFile" | "puttySessionName" | "puttyCredentials" | "puttyUnsupportedProtocol" | "puttyDefaultUser" }
  | { kind: "puttyInvalidOption"; option: string }
  | { kind: "puttyUnsupportedOptions"; options: string }
  | { kind: "mobaxtermFile" | "mobaxtermSession" | "mobaxtermUnsupportedSession" | "mobaxtermInvalidPort"
    | "mobaxtermInvalidGroup" | "mobaxtermInvalidGateway" | "mobaxtermDefaultUser" | "mobaxtermKeyPath"
    | "mobaxtermUnsupportedSettings" }
  | { kind: "xshellCredentials" | "xshellFile" | "xshellFolderLimit" | "xshellInvalidPort"
    | "xshellUnsupportedSession" | "xshellDefaultUser" | "xshellKeyPath" | "xshellUnsupportedSettings"
    | "xshellUnsupportedProxy" | "xshellInvalidJumpHost" }
  | { kind: "securecrtCredentials" | "securecrtFile" | "securecrtFolderLimit" | "securecrtInvalidPort"
    | "securecrtUnsupportedSession" | "securecrtDefaultUser" | "securecrtKeyPath" | "securecrtUnsupportedSettings"
    | "securecrtUnsupportedFirewall" | "securecrtJumpHostUnavailable" }
  | { kind: "windtermFile" | "windtermSession" | "windtermUnsupportedSession" | "windtermInvalidPort"
    | "windtermInvalidGroup" | "windtermCredentials" | "windtermDefaultUser" | "windtermKeyPath" }
  | { kind: "windtermUnsupportedSettings"; settings: string }
  | { kind: "finalshellFile" | "finalshellFolderLimit" | "finalshellSession" | "finalshellUnsupportedSession"
    | "finalshellInvalidPort" | "finalshellInvalidGroup" | "finalshellCredentials" | "finalshellDefaultUser"
    | "finalshellKeyPath" }
  | { kind: "finalshellUnsupportedSettings"; settings: string }
  | { kind: "electermFile" | "electermSession" | "electermUnsupportedSession" | "electermInvalidPort"
    | "electermInvalidGroup" | "electermDefaultUser" | "electermCredentials" | "electermKeyPath"
    | "electermUnsupportedTunnel" }
  | { kind: "electermUnsupportedSettings"; settings: string };

/** One thing an import left out (`sshastra_core::host_import::ImportIssue`). */
export interface ImportIssue {
  /** The Host alias, directive, or PuTTY session name. */
  entry: string;
  line?: number;
  /** The whole Host was left out, not just part of it. */
  dropped: boolean;
  problem: ImportProblem;
}

/** What an import did, by Host name (`sshastra_core::hosts::ImportReport`). */
export interface ImportReport {
  imported: string[];
  /** Checked, but already saved under that name (or a duplicate), so left alone. */
  skipped: string[];
  issues: ImportIssue[];
  proxyCommands: { host: string; command: string }[];
  /** Imported under a numbered name because theirs was taken. */
  renamed: { from: string; to: string }[];
}

/** How a source entry relates to the saved Hosts (`sshastra_core::hosts::CandidateStatus`). */
export type ImportCandidateStatus = "new" | "nameTaken" | "duplicate" | "linked";

/** One Host an import source offers (`sshastra_core::hosts::ImportCandidate`). */
export interface ImportCandidate {
  /** Its index in the source, as `ImportChoices.selected` names it. */
  index: number;
  name: string;
  address: string;
  port: number;
  user: string;
  groupPath: string[];
  identityFile: string | null;
  jumpHost: string | null;
  /** The entry of this source that is its Jump host. */
  jumpIndex: number | null;
  proxyCommand: string | null;
  forwards: number;
  status: ImportCandidateStatus;
  /** What of this Host could not be imported. */
  issues: ImportIssue[];
}

/** What a parsed source offers before anything is saved (`hosts_import_preview`). */
export interface ImportPreview {
  /** Names this preview to `commitHostImport`. */
  id: number;
  hosts: ImportCandidate[];
  /** Issues about no listed Host: entries left out, unreadable files and directives. */
  issues: ImportIssue[];
}

/** What happens to a new Host whose name is already used here. */
export type NameClash = "skip" | "rename";

export interface ImportChoices {
  /** Indices of the checked entries. */
  selected: number[];
  clash: NameClash;
}

export type HostImportSource =
  | { kind: "sshConfig" }
  | { kind: "csv"; path: string }
  | { kind: "putty"; path: string }
  | { kind: "mobaxterm"; path: string }
  | { kind: "xshell"; path: string }
  | { kind: "securecrt"; path: string }
  | { kind: "windterm"; path: string }
  | { kind: "finalshell"; path: string }
  | { kind: "electerm"; path: string };

/** An app whose Hosts import from a file or folder (`sshastra_core::host_import::ImportFormat`). */
export type ImportFormat = Exclude<HostImportSource["kind"], "sshConfig">;

/** Which source a chosen file or folder is (`hosts_import_recognize`); `format` null: none recognized it. */
export interface RecognizedSource {
  folder: boolean;
  format: ImportFormat | null;
}

/** Tells by its content which app the file or folder at `path` comes from; reads only. */
export function recognizeImportSource(path: string): Promise<RecognizedSource> {
  return invoke("hosts_import_recognize", { path });
}

/** Reads and parses the chosen source; saves nothing. A newer preview replaces this Window's last one. */
export function previewHostImport(source: HostImportSource): Promise<ImportPreview> {
  return invoke("hosts_import_preview", { source });
}

/** Saves the checked entries of preview `id` (and the Jump hosts they need). */
export function commitHostImport(id: number, choices: ImportChoices): Promise<{ tree: HostTree; report: ImportReport }> {
  return invoke("hosts_import_commit", { id, choices });
}

/** Drops this Window's import preview without saving anything. */
export function cancelHostImport(): Promise<void> {
  return invoke("hosts_import_cancel");
}

/** What an import added and left out (`sshastra_core::hosts::ImportSummary`). */
export interface ImportSummary {
  hostsAdded: number;
  groupsAdded: number;
  /** Names of Hosts not added because a Host with that name already exists. */
  skippedHosts: string[];
}

/** Writes the Host list, or a selection with its Jump hosts, to an export file. */
export function exportHosts(path: string, ids?: readonly HostId[]): Promise<void> {
  return invoke("hosts_export", { path, ids: ids ?? null });
}

/** Adds the Groups and Hosts of the export file at `path`; returns what changed and the new tree. */
export function importHosts(path: string): Promise<{ summary: ImportSummary; tree: HostTree }> {
  return invoke("hosts_import", { path });
}
