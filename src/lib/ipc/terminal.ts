import type { AgentReviewRequest } from "./agent-review";
import { Channel, invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type { FileEntry } from "./files";
import type { TransferHost } from "./transfers";

/** Mirrors `sshastra_core::terminal::TerminalId`. */
export type TerminalId = number;

export interface TerminalSize {
  cols: number;
  rows: number;
}

export interface LocalShell {
  id: string;
  label: string;
}

interface OpenedLocalTerminal {
  id: TerminalId;
  shellProgram: string;
  wslDistribution: string | null;
}

export function listLocalShells(): Promise<LocalShell[]> {
  return invoke("local_terminal_shells");
}

/**
 * Where a remote Terminal stands after its Connection dropped (mirrors
 * `sshastra_core::terminal::ConnectionState`). `connected` means it is back, with a new shell;
 * `resumed` that it is back attached to the same Durable Terminal, whose programs kept running.
 */
export type ConnectionState =
  | { state: "connected" }
  | { state: "resumed" }
  | { state: "reconnecting"; attempt: number; attempts: number }
  /** No more automatic tries; `reconnectTerminal` tries again. */
  | { state: "disconnected"; reason: string; reportReconnectFailure: boolean; kind?: string };

/** `restricted`, `multiplexer` and `noPrompt`: nothing was typed into the shell (nor for an `unsupported` login shell the core could not identify). */
export type ShellIntegrationStatus =
  | "available" | "disabled" | "unsupported" | "restricted" | "multiplexer" | "noPrompt" | "timedOut";

export type ShellIntegrationEvent =
  | { type: "availability"; status: ShellIntegrationStatus }
  | { type: "promptStart"; promptId: number }
  | { type: "commandStart"; commandLine: string | null; trusted: boolean }
  | { type: "commandEnd"; exitCode: number };

/** Whether a Connection state means the Terminal's shell is reachable. */
export function isUp(state: ConnectionState): state is Extract<ConnectionState, { state: "connected" | "resumed" }> {
  return state.state === "connected" || state.state === "resumed";
}

/**
 * A Durable Terminal a remote pane shows (ADR 0004): its id on the Host and the helper's raw
 * offset a restarted app replays its output from.
 */
export interface DurableTerminalRef {
  id: string;
  from: number;
  /**
   * The check value of the Shell integration hook in its shell (`sshastra_core::terminal::MarkerCheck`),
   * so a restarted app trusts its command lines again. Kept with the pane, never in a saved screen.
   */
  check?: string;
}

/**
 * How a pane attaches to its Durable Terminal: from a saved screen's end, `integrated` says
 * whether Shell integration was on in the shell there.
 */
export interface DurableTerminalAttach extends DurableTerminalRef {
  integrated?: boolean;
}

export type TerminalOutputKind = "log" | "recording";

interface AgentScreenRequest {
  requestId: number;
  scrollbackLines: number;
}

export interface AgentScreenSnapshot {
  screen: string;
  scrollback: string;
  truncated: boolean;
}

/**
 * An In-terminal transfer asking this Terminal's renderer something (`terminal_transfer_answer`): the folder
 * a download (`tsz`) goes to, or the files / folders an upload (`trz`, `trz -d`) sends.
 */
export interface TransferQuestion {
  requestId: number;
  /** `acceptDownload`: whether to take files a program on the Host offers (`answerDownloadQuestion`). */
  question: "acceptDownload" | "downloadDirectory" | "uploadFiles" | "uploadFolders";
}

export type TerminalOutputStatus =
  | { state: "active" }
  | { state: "stopped" }
  | { state: "failed"; message: string };

/** Why a remote Terminal left tmux view. */
export type TmuxLeft =
  /** tmux control mode ended; `message` is tmux's reason, if it gave one. */
  | { reason: "exited"; message: string | null }
  /** The Connection dropped, taking the tmux client with it (the tmux session goes on on the Host). */
  | { reason: "connectionLost" };

/**
 * What tmux notifies in control mode (`terminal::tmux::Notification` in core). Windows are
 * `@<n>`, panes `%<n>` and sessions `$<n>` in tmux, plain numbers here.
 */
export type TmuxNotification =
  | { type: "windowAdd" | "windowClose" | "unlinkedWindowAdd" | "unlinkedWindowClose"; window: number }
  | { type: "windowRenamed" | "unlinkedWindowRenamed"; window: number; name: string }
  /** `layout` is tmux's layout description (`parseTmuxLayout`); `flags` has `*` for the current window, `Z` when zoomed. */
  | { type: "layoutChange"; window: number; layout: string; visibleLayout: string | null; flags: string }
  | { type: "windowPaneChanged"; window: number; pane: number }
  | { type: "sessionChanged"; session: number; name: string }
  | { type: "sessionRenamed"; session: number | null; name: string }
  | { type: "sessionWindowChanged"; session: number; window: number }
  | { type: "sessionsChanged" }
  | { type: "clientSessionChanged"; client: string; session: number; name: string }
  | { type: "clientDetached"; client: string }
  | { type: "paneModeChanged" | "pause" | "continue"; pane: number }
  | { type: "pasteBufferChanged" | "pasteBufferDeleted"; name: string }
  | { type: "message" | "configError"; text: string }
  | { type: "unknown"; line: string };

/**
 * The tmux session a tmux view shows, as tmux reported it (`terminal::tmux::TmuxSession` in core):
 * its server's socket and process id, the session id (`$<n>`) and when it was created. Given back
 * to `openRemoteTerminal` after a restart, the new shell attaches to that very session again.
 */
export interface TmuxSessionRef {
  socket: string;
  server: number;
  session: number;
  created: number;
}

/**
 * A remote Terminal entering or leaving tmux view (`tmux -CC`), tmux notifying something in it,
 * the session it shows, or a new shell that could not attach to that session again (`notResumed`).
 */
export type TmuxViewChange =
  | { type: "entered" }
  | { type: "notification"; notification: TmuxNotification }
  | ({ type: "left" } & TmuxLeft)
  | { type: "session"; session: TmuxSessionRef }
  | { type: "notResumed" };

/** tmux's answer to one command (`tmuxCommand`): `ok` is false for an error, `lines` what it printed. */
export interface TmuxReply {
  ok: boolean;
  lines: string[];
}

/**
 * How a remote Terminal's live Connection answers (`ssh::ConnectionHealth` in core): `slow` once
 * an answer took 500 ms or a request has waited that long, `unresponsive` once a request has waited
 * 3 s while the transport has not failed. Nothing disconnects on it.
 */
export type ConnectionHealth = "normal" | "slow" | "unresponsive";

export type TerminalEvent =
  | { type: "output"; data: Uint8Array }
  /** When the output after it arrived (epoch ms), for the time column; at most one every 100 ms. */
  | { type: "outputTime"; at: number }
  /** Remote Terminals only. */
  | { type: "connection"; state: ConnectionState }
  /** Remote Terminals only: the Connection's health changed (sent while it is up). */
  | { type: "health"; health: ConnectionHealth }
  /** A Durable Terminal's output the Host dropped before the app received it. */
  | { type: "outputGap"; missing: number }
  /** The remote Terminal's shell is this Durable Terminal. */
  | { type: "durable"; durable: DurableTerminalRef }
  /** Output a restarted app replays from a Durable Terminal starts (`true`) or has all arrived. */
  | { type: "replaying"; replaying: boolean }
  /** The shell's current directory, from the local process or remote Shell integration. */
  | { type: "cwd"; path: string }
  | { type: "shellIntegration"; event: ShellIntegrationEvent }
  /** Remote Terminals only: tmux control mode started or ended; the screen gets no output meanwhile. */
  | { type: "tmux"; change: TmuxViewChange }
  /** In tmux view: what a tmux pane printed. Acknowledged like screen output once written. */
  | { type: "tmuxOutput"; pane: number; data: Uint8Array }
  /** In tmux view: what draws a tmux pane as tmux holds it, from a reset (`tmuxHistory`); acknowledged the same way. */
  | { type: "tmuxHistory"; pane: number; data: Uint8Array }
  | { type: "terminalLog" | "recording"; status: TerminalOutputStatus }
  | { type: "agentScreen"; request: AgentScreenRequest }
  | { type: "inTerminalTransfer"; question: TransferQuestion }
  /** The core no longer waits for the answer to this question (its transfer ended). */
  | { type: "inTerminalTransferWithdrawn"; requestId: number }
  /** An In-terminal transfer started or ended in this Terminal. */
  | { type: "inTerminalTransferRunning"; running: boolean }
  | { type: "agentReview"; request: AgentReviewRequest }
  | { type: "agentReviewClosed"; id: number }
  | { type: "localShellFallback" }
  /** Remote Terminals only: a post-login command waited in vain for this text; the rest were not typed. */
  | { type: "loginCommandsStopped"; waitFor: string }
  /** Remote Terminals only: the server refused these of the Host's environment variables for the new shell. */
  | { type: "environmentRefused"; names: string[] }
  /** Remote Terminals only: X11 programs in the new shell cannot show their windows, though the Host has X11 forwarding on. */
  | { type: "x11Unavailable"; problem: X11Problem }
  | { type: "moveFence"; token: string }
  | { type: "exit"; code: number | null };

/**
 * Why X11 forwarding does not work in a new shell (core `ssh::X11Problem`). With `noServer` it
 * does once an X server runs at `display`.
 */
export type X11Problem =
  | { reason: "refused" }
  | { reason: "noDisplay" }
  | { reason: "noServer"; display: string };

/** Raw message shape on a Terminal's channel (see `src-tauri/src/commands/terminal.rs`). */
export type TerminalMessage =
  | ArrayBuffer
  | number[]
  | { outputTime: number }
  | { connection: ConnectionState }
  | { health: ConnectionHealth }
  | { outputGap: number }
  | { durable: DurableTerminalRef }
  | { replaying: boolean }
  | { cwd: string }
  | { shellIntegration: ShellIntegrationEvent }
  | { tmux: TmuxViewChange }
  /** `data` is base64. */
  | { tmuxOutput: { pane: number; data: string } }
  | { tmuxHistory: { pane: number; data: string } }
  | { terminalLog: TerminalOutputStatus }
  | { recording: TerminalOutputStatus }
  | { agentScreen: AgentScreenRequest }
  | { inTerminalTransfer: TransferQuestion }
  | { inTerminalTransferWithdrawn: number }
  | { inTerminalTransferRunning: boolean }
  | { agentReview: AgentReviewRequest }
  | { agentReviewClosed: number }
  | { localShellFallback: true }
  | { loginCommandsStopped: string }
  | { environmentRefused: string[] }
  | { x11Unavailable: X11Problem }
  | { moveFence: string }
  | { exitCode: number | null };

export function decodeTerminalMessage(message: TerminalMessage): TerminalEvent {
  if (message instanceof ArrayBuffer) return { type: "output", data: new Uint8Array(message) };
  if (Array.isArray(message)) return { type: "output", data: Uint8Array.from(message) };
  if ("outputTime" in message) return { type: "outputTime", at: message.outputTime };
  if ("connection" in message) return { type: "connection", state: message.connection };
  if ("health" in message) return { type: "health", health: message.health };
  if ("outputGap" in message) return { type: "outputGap", missing: message.outputGap };
  if ("loginCommandsStopped" in message) return { type: "loginCommandsStopped", waitFor: message.loginCommandsStopped };
  if ("environmentRefused" in message) return { type: "environmentRefused", names: message.environmentRefused };
  if ("x11Unavailable" in message) return { type: "x11Unavailable", problem: message.x11Unavailable };
  if ("durable" in message) return { type: "durable", durable: message.durable };
  if ("replaying" in message) return { type: "replaying", replaying: message.replaying };
  if ("cwd" in message) return { type: "cwd", path: message.cwd };
  if ("shellIntegration" in message) return { type: "shellIntegration", event: message.shellIntegration };
  if ("tmux" in message) return { type: "tmux", change: message.tmux };
  if ("tmuxOutput" in message) {
    return { type: "tmuxOutput", pane: message.tmuxOutput.pane, data: Uint8Array.from(atob(message.tmuxOutput.data), (c) => c.charCodeAt(0)) };
  }
  if ("tmuxHistory" in message) {
    return { type: "tmuxHistory", pane: message.tmuxHistory.pane, data: Uint8Array.from(atob(message.tmuxHistory.data), (c) => c.charCodeAt(0)) };
  }
  if ("terminalLog" in message) return { type: "terminalLog", status: message.terminalLog };
  if ("recording" in message) return { type: "recording", status: message.recording };
  if ("agentReview" in message) return { type: "agentReview", request: message.agentReview };
  if ("agentReviewClosed" in message) return { type: "agentReviewClosed", id: message.agentReviewClosed };
  if ("agentScreen" in message) return { type: "agentScreen", request: message.agentScreen };
  if ("inTerminalTransfer" in message) return { type: "inTerminalTransfer", question: message.inTerminalTransfer };
  if ("inTerminalTransferWithdrawn" in message) {
    return { type: "inTerminalTransferWithdrawn", requestId: message.inTerminalTransferWithdrawn };
  }
  if ("inTerminalTransferRunning" in message) {
    return { type: "inTerminalTransferRunning", running: message.inTerminalTransferRunning };
  }
  if ("moveFence" in message) return { type: "moveFence", token: message.moveFence };
  if ("localShellFallback" in message) return { type: "localShellFallback" };
  return { type: "exit", code: message.exitCode };
}

/**
 * Starts a Local terminal. Output is pushed to `onEvent` as soon as the shell
 * produces it; the last event is always `exit`.
 */
export async function openLocalTerminal(
  size: TerminalSize,
  onEvent: (event: TerminalEvent) => void,
  cwd?: string,
  shellId?: string,
): Promise<OpenedLocalTerminal> {
  const channel = new Channel<TerminalMessage>((message) => onEvent(decodeTerminalMessage(message)));
  return invoke("local_terminal_open", { size, onEvent: channel, cwd, shellId });
}

/** Resolves file paths and the login shell within the selected WSL distribution. */
export function resolveWslPaths(distribution: string, paths: string[]): Promise<{ shellProgram: string; paths: string[] } | null> {
  return invoke("local_terminal_wsl_paths", { distribution, paths });
}

/** Ends the Connection under remote Terminal `id` now; everything on it drops and waits for Reconnect. */
export function disconnectTerminal(id: TerminalId): Promise<void> {
  return invoke("terminal_disconnect", { id });
}

/** What else drops with the Connection under remote Terminal `id`. */
export interface DisconnectImpact {
  /** Other Terminals on that Connection, in every Window. */
  otherTerminals: number;
  /** The Host's running Port forwards. */
  forwards: number;
  /** "Connect only" holds the Host connected. */
  held: boolean;
}

export function disconnectImpact(id: TerminalId): Promise<DisconnectImpact> {
  return invoke("terminal_disconnect_impact", { id });
}

const pendingWrites = new Map<TerminalId, Set<Promise<void>>>();

export function writeTerminal(id: TerminalId, data: string, generation?: number): Promise<void> {
  const write = invoke<void>("terminal_write", { id, data, ...(generation !== undefined && { generation }) });
  let pending = pendingWrites.get(id);
  if (!pending) pendingWrites.set(id, pending = new Set());
  pending.add(write);
  const settled = () => {
    pending.delete(write);
    if (pending.size === 0) pendingWrites.delete(id);
  };
  void write.then(settled, settled);
  return write;
}

export async function drainTerminalWrites(ids: readonly TerminalId[]): Promise<void> {
  await Promise.allSettled(ids.flatMap((id) => [...pendingWrites.get(id) ?? []]));
}

type TmuxDirection = "left" | "right" | "up" | "down";

/**
 * One thing done to tmux's windows and panes, or to the size of the app's tmux client
 * (`terminal::tmux::TmuxAction` in core, which builds the tmux command). Windows and panes are
 * the ids tmux reported.
 */
export type TmuxAction =
  /** `horizontal`: the new pane goes beside; `vertical`: below. */
  | { type: "splitPane"; pane: number; orientation: "horizontal" | "vertical" }
  | { type: "killPane" | "selectPane"; pane: number }
  | { type: "killWindow" | "selectWindow"; window: number }
  /** A blank name gives the naming back to tmux. */
  | { type: "renameWindow"; window: number; name: string }
  /** Moves the pane's edge on that side by `cells`. */
  | { type: "resizePane"; pane: number; direction: TmuxDirection; cells: number }
  | { type: "resizePaneTo"; pane: number; cols?: number; rows?: number }
  | { type: "swapPane"; source: number; target: number }
  /** `source` goes beside `target` on `side`. */
  | { type: "movePane"; source: number; target: number; side: TmuxDirection }
  | { type: "refreshClient"; cols: number; rows: number };

/**
 * Fetches a tmux pane's history in a Terminal in tmux view: it arrives as a `tmuxHistory` event
 * before the pane's later output. Rejects when tmux could not give it.
 */
export function tmuxHistory(id: TerminalId, pane: number): Promise<void> {
  return invoke("terminal_tmux_history", { id, pane });
}

/** Does `action` in a Terminal in tmux view and resolves with tmux's reply (rejects as `tmuxCommand` does). */
export function tmuxAction(id: TerminalId, action: TmuxAction): Promise<TmuxReply> {
  return invoke("terminal_tmux_action", { id, action });
}

/**
 * Sends one tmux command line to a Terminal in tmux view, e.g. `detach-client`, and resolves with
 * tmux's reply. Rejects when the Terminal is not in tmux view or leaves it before the reply.
 */
export function tmuxCommand(id: TerminalId, command: string): Promise<TmuxReply> {
  return invoke("terminal_tmux_command", { id, command });
}

/** Changes directories on the same prompt the File panel observed, if it is still idle. */
export function followFileDirectory(id: TerminalId, promptId: number, path: string): Promise<void> {
  return invoke("terminal_follow_file_directory", { id, promptId, path });
}

/** Lists one directory using the running Terminal's SSH transport. No login is attempted. */
export async function listTerminalPaths(id: TerminalId, generation: number, query: {
  directory: string;
  prefix: string;
  directoriesOnly: boolean;
}, signal: AbortSignal): Promise<FileEntry[] | null> {
  if (signal.aborted) return null;
  const cancel = () => { void invoke("terminal_completion_cancel", { id, request: onStart.id }).catch(() => undefined); };
  const onStart = new Channel<null>(() => {
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    const result = await invoke<{ entries: FileEntry[] } | null>("terminal_completion_paths", {
      id, generation, query, onStart,
    });
    return signal.aborted ? null : result?.entries ?? null;
  } finally {
    onStart.onmessage = () => undefined;
    signal.removeEventListener("abort", cancel);
  }
}

/**
 * Tells the core that xterm has written `bytes` more of this Terminal's output.
 * The core stops reading the shell while too much output is unacknowledged.
 */
export function acknowledgeTerminalOutput(id: TerminalId, bytes: number): Promise<void> {
  return invoke("terminal_output_ack", { id, bytes });
}

export function resizeTerminal(id: TerminalId, size: TerminalSize): Promise<void> {
  return invoke("terminal_resize", { id, size });
}

/** Streams the latest keepalive round-trip time in milliseconds for this Terminal's Connection. */
export function watchTerminalLatency(id: TerminalId, emit: (milliseconds: number | null) => void): () => void {
 let active = true;
  const onSample = new Channel<number | null>((sample) => { if (active) emit(sample); });
  const started = invoke<void>("terminal_latency_start", { id, onSample });
  void started.catch(() => { if (active) emit(null); });
  return () => {
    active = false;
    void started.then(() => invoke("terminal_latency_stop", { id, subscription: onSample.id })).catch(() => undefined);
  };
}

/** Tries a remote Terminal's dropped Connection again now. */
export function reconnectTerminal(id: TerminalId): Promise<void> {
  return invoke("terminal_reconnect", { id });
}

/**
 * Makes a remote Terminal's shell report its directory once (a `cwd` event follows), by typing a
 * command into it: for shells ShellIntegration does not cover, or with it turned off.
 */
export function reportTerminalCwd(id: TerminalId): Promise<void> {
  return invoke("terminal_report_cwd", { id });
}

export function setTerminalTitle(id: TerminalId, title: string): Promise<void> {
  return invoke("terminal_set_title", { id, title });
}

export function answerAgentScreen(requestId: number, snapshot: AgentScreenSnapshot): Promise<void> {
  return invoke("terminal_agent_screen", { requestId, snapshot });
}

/**
 * Closes a Terminal. With `detach`, a Durable Terminal keeps running on its Host; otherwise its
 * shell ends. Other Terminals end either way.
 */
export function closeTerminal(id: TerminalId, detach = false): Promise<void> {
  return invoke("terminal_close", { id, detach });
}

export function setTerminalOutput(id: TerminalId, kind: TerminalOutputKind, action: "start" | "stop"): Promise<void> {
  return invoke(`terminal_${kind}_${action}`, { id });
}

export function pickTerminalOutputDirectory(title: string): Promise<string | null> {
  return open({ directory: true, multiple: false, title });
}

/** Answers an In-terminal transfer question: the download folder or the files to upload, or `null` to decline. */
export function answerTransferQuestion(requestId: number, paths: string[] | null): Promise<void> {
  return invoke("terminal_transfer_answer", { requestId, paths });
}

/** Answers whether to take a download; `remember` keeps the answer on the saved Host. */
export function answerDownloadQuestion(requestId: number, accept: boolean, remember: boolean): Promise<void> {
  return invoke("terminal_transfer_accept", { requestId, accept, remember });
}

/** The native picker for what an In-terminal upload sends: files, or folders; `null` if cancelled. */
export async function pickInTerminalUploads(folders: boolean, title: string): Promise<string[] | null> {
  const picked = await open({ multiple: true, directory: folders, title });
  return picked && picked.length > 0 ? picked : null;
}

/** Broadcast types into this remote Terminal (`on`) or no longer does: no In-terminal transfer starts while it does. */
export function setTerminalBroadcasting(id: TerminalId, on: boolean): Promise<void> {
  return invoke("terminal_set_broadcasting", { id, on });
}

/** Browse mode is on in this remote Terminal's view (`on`) or off: no idle keepalive is typed while it is on. */
export function setTerminalBrowsing(id: TerminalId, on: boolean): Promise<void> {
  return invoke("terminal_set_browsing", { id, on });
}

/** Uploads dropped `paths` with an In-terminal transfer, typing `trz` only while the shell is still at `promptId`. */
export function uploadAtPrompt(id: TerminalId, promptId: number, paths: string[]): Promise<void> {
  return invoke("terminal_upload_at_prompt", { id, promptId, paths });
}

/** Whether a remote Terminal's Host has the In-terminal upload program (`trz`). */
export function inTerminalUploadAvailable(id: TerminalId): Promise<boolean> {
  return invoke("terminal_in_terminal_upload_available", { id });
}

/** Saves an image-only clipboard and returns its local or uploaded PNG path. */
export function saveClipboardImage(
  id: TerminalId, target?: { host: TransferHost; generation: number },
): Promise<string | null> {
  return invoke("terminal_save_clipboard_image", { id, ...target });
}
