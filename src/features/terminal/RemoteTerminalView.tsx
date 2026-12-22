import type { TmuxWorkspaceChange } from "@/features/tmux/tmux-view";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { notifySystem } from "@/features/notifications/system-notifications";
import { addConnectionDetail, formatConnectionDetails, promptAnswered, updateConnectionSteps, type ConnectionDetail } from "@/features/connect/connection-details";
import type { ConnectErrorFixes } from "@/features/connect/ConnectErrorPanel";
import { ConnectionView, type ObservedProgress } from "@/features/connect/ConnectionView";
import { ConnectPromptDialog } from "@/features/connect/ConnectPromptDialog";
import { ConnectionHealthBanner } from "@/features/connect/ConnectionHealthBanner";
import { connectionHealths, usePaneHealth } from "@/features/connect/connection-health";
import { DisconnectedOverlay } from "@/features/connect/DisconnectedOverlay";
import { disconnectDropsMore } from "@/features/connect/disconnect-impact";
import { DisconnectQuestion } from "@/features/connect/DisconnectQuestion";
import { fileBrowsers } from "@/features/files/fileBrowsers";
import type { HostEditorFocus } from "@/features/hosts/hostForm";
import { hostsStore } from "@/features/hosts/hostsStore";
import { terminalCwds } from "@/features/files/terminalCwds";
import { showToast } from "@/features/toasts/toastStore";
import { transfersStore } from "@/features/transfers/transfersStore";
import { useOsFileDrop } from "@/features/transfers/use-os-file-drop";
import { paneSignals } from "@/features/workspace/pane-signals";
import { privacyModeSetting, workspaceHostName } from "@/features/workspace/privacy-mode";
import {
  connectPromptChannel,
  openRemoteTerminal,
  readCommandError,
  refusal,
  type CommandError,
  type ConnectPrompt,
  type PromptAnswer,
} from "@/lib/ipc/connect";
import { remoteHomeDirectory } from "@/lib/ipc/files";
import { isTemporaryHost, type Host } from "@/lib/ipc/hosts";
import type { SshLinkTarget } from "@/lib/ipc/launches";
import {
  disconnectImpact,
  disconnectTerminal,
  inTerminalUploadAvailable,
  isUp,
  reconnectTerminal,
  setTerminalTitle,
  type ConnectionState,
  type DisconnectImpact,
  type DurableTerminalRef,
  type TerminalId,
  type TmuxSessionRef,
} from "@/lib/ipc/terminal";
import { transferHost } from "@/lib/ipc/transfers";
import { getSetting, setSetting, useSetting } from "@/lib/storage";
import type { ConnectionStatus, ReconnectProgress, TerminalEnd } from "@/features/workspace/tabs";
import { incomingPane } from "@/features/workspace/tab-window-move";
import { stageMovedTerminal } from "@/lib/ipc/windows";
import { quoteRemotePaths } from "./dropped-paths";
import { terminalSetting } from "./terminal-prefs";
import { TerminalSurface, type InTerminalUpload, type OpenTerminal } from "./TerminalSurface";

/** The tab dot while a dropped Connection is retried. */
const statusAfterDrop: Record<ConnectionState["state"], ConnectionStatus> = {
  connected: "connected",
  resumed: "connected",
  reconnecting: "connecting",
  disconnected: "disconnected",
};

/**
 * Files dropped on the Terminal: first whether to upload them (`inTerminal`: an In-terminal transfer is offered,
 * the Host has `trz`; `tmux`: in tmux view, where only the upload works), then (if the shell has not said) where to.
 */
type DropQuestion =
  | { step: "action"; paths: string[]; inTerminal: boolean; tmux?: true }
  | { step: "destination"; paths: string[]; panelPath: string | null };

interface PendingPrompt {
  prompt: ConnectPrompt;
  resolve: (answer: PromptAnswer) => void;
}

interface Recovery {
  state: Exclude<ConnectionState, { state: "connected" | "resumed" }>;
  steps: ObservedProgress[];
}

interface RemoteTerminalViewProps {
  paneId: string;
  host: Host;
  initialCwd?: string;
  expectedTarget?: SshLinkTarget;
  /** The Durable Terminal this pane showed before the app restarted: attach to it again. */
  durable?: DurableTerminalRef;
  /** The tmux session its tmux view showed (`Pane.tmuxSession`): a restored pane's new shell attaches to it again. */
  tmuxSession?: TmuxSessionRef;
  savedHostTerminal?: boolean;
  /** Whether this is the focused pane of the shown tab. */
  active?: boolean;
  /** Non-focused splits in the shown tab can also receive dropped files. */
  visible?: boolean;
  /** Opens the Host editor, at the key for `"key"`, for this Host or a Jump host on its way. */
  onEditHost(host?: Host, focus?: HostEditorFocus): void;
  onClose(): void;
  /** Startup restoration can ask sign-in questions before this pane is focused. */
  showPrompts?: boolean;
  onTitleChange?(title: string): void;
  /**
   * Connecting until the shell runs, then connected; disconnected once it ends or the connect fails.
   * After the Connection drops: connecting while it reconnects, disconnected once the tries give up.
   */
  onStatusChange?(status: ConnectionStatus, reconnecting?: ReconnectProgress): void;
  /** Its shell reported its directory (ShellIntegration, or when asked with `reportTerminalCwd`). */
  onCwd?(path: string): void;
  /** Its Terminal opened (`null`: it ended). */
  onTerminal?(id: TerminalId | null, savedHost: boolean): void;
  /** Its shell exited, or its dropped Connection could not be reopened; sent before `onStatusChange`. */
  onEnded?(end: TerminalEnd): void;
  /** Its shell is this Durable Terminal (`undefined` with `ended`: its shell ended). */
  onDurable?(durable: DurableTerminalRef | undefined, ended?: boolean): void;
  /** It entered or left tmux view, or its tmux windows changed. */
  onTmux?(change: TmuxWorkspaceChange): void;
}

/**
 * A remote Terminal: connects (asking about host keys and the
 * password in a dialog) and then shows the remote shell.
 */
export function RemoteTerminalView({
  paneId,
  host,
  initialCwd,
  expectedTarget,
  durable,
  tmuxSession,
  savedHostTerminal,
  active = true,
  visible = active,
  onEditHost,
  onClose,
  showPrompts = active,
  onTitleChange,
  onStatusChange,
  onCwd,
  onTerminal,
  onEnded,
  onDurable,
  onTmux,
}: RemoteTerminalViewProps) {
  const { t } = useTranslation();
  const [privacyMode] = useSetting(privacyModeSetting);
  const temporary = isTemporaryHost(host);
  const displayHost = { id: host.id, name: workspaceHostName(host, privacyMode) };
  const [pending, setPending] = useState<PendingPrompt | null>(null);
  const [error, setError] = useState<CommandError | null>(null);
  const [opened, setOpened] = useState(false);
  const [connected, setConnected] = useState(false);
  const [steps, setSteps] = useState<ObservedProgress[]>([]);
  const [dropQuestion, setDropQuestion] = useState<DropQuestion | null>(null);
  const [rememberDrop, setRememberDrop] = useState(false);
  // In tmux view the core types nothing into the shell: dropped files can only be uploaded.
  const inTmux = useRef(false);

  // Set while the Connection is down; the Terminal stays mounted under the overlay.
  const [recovery, setRecovery] = useState<Recovery | null>(null);
  // Connection details: every step, question and state change of the current Connection, in memory only.
  const [details, setDetails] = useState<ConnectionDetail[]>([]);
  const record = useCallback((detail: ConnectionDetail, dropped = false) => {
    setDetails((previous) => addConnectionDetail(previous, detail, { dropped }));
  }, []);
  const terminalId = useRef<TerminalId | null>(null);
  const onSavedHost = useRef(false);
  const shellTitle = useRef("");
  const dropTarget = useRef<HTMLDivElement>(null);
  const upload = async (paths: string[], directory: string | null) => {
    try {
      const path = directory ?? await remoteHomeDirectory(host.id);
      await transfersStore.getState().upload(transferHost(host), paths, path);
    } catch {
      showToast((t) => t("terminal.fileDrop.uploadFailed", { host: displayHost.name }), "error");
    }
  };
  const uploadDropped = (paths: string[]) => {
    const path = terminalCwds.lastReported(paneId);
    if (path !== undefined) void upload(paths, path);
    else setDropQuestion({ step: "destination", paths, panelPath: fileBrowsers.find(paneId)?.getState().path ?? null });
  };
  const typeRef = useRef<((text: string) => Promise<void>) | null>(null);
  const uploadRef = useRef<((paths: string[]) => Promise<InTerminalUpload>) | null>(null);
  /** Whether this Connection's Host has `trz`, asked once per Connection on the first drop. */
  const trzCheck = useRef<Promise<boolean> | null>(null);
  const hasTrz = () => {
    const id = terminalId.current;
    if (id === null) return Promise.resolve(false);
    trzCheck.current ??= inTerminalUploadAvailable(id).catch(() => false);
    return trzCheck.current;
  };
  const uploadInTerminal = async (paths: string[]) => {
    try {
      const result = await (uploadRef.current?.(paths) ?? Promise.resolve<InTerminalUpload>("notAtPrompt"));
      if (result === "notAtPrompt") showToast((t) => t("terminal.fileDrop.inTerminalNotAtPrompt"), "error");
      if (result === "broadcasting") showToast((t) => t("terminal.fileDrop.inTerminalBroadcasting"), "error");
    } catch {
      showToast((t) => t("terminal.fileDrop.inTerminalFailed"), "error");
    }
  };
  const typePaths = async (paths: string[]) => {
    try {
      const text = quoteRemotePaths(paths);
      if (text === null || !typeRef.current) throw new Error("Cannot type these paths into the shell");
      await typeRef.current(text);
    } catch {
      showToast((t) => t("terminal.fileDrop.pasteFailed"), "error");
    }
  };
  const dropped = async (paths: string[]) => {
    const action = getSetting(terminalSetting).remoteFileDrop;
    if (action === "upload") return uploadDropped(paths);
    if (inTmux.current) {
      setRememberDrop(false);
      return setDropQuestion({ step: "action", paths, inTerminal: false, tmux: true });
    }
    if (action === "path") return void typePaths(paths);
    // Offered only when the Host has the program; otherwise the question leaves it out.
    const inTerminal = await hasTrz();
    if (action === "inTerminal" && inTerminal) return void uploadInTerminal(paths);
    setRememberDrop(false);
    setDropQuestion({ step: "action", paths, inTerminal });
  };
  const drop = useOsFileDrop(dropTarget, visible && connected, (paths) => void dropped(paths));
  const chooseDropAction = (action: "upload" | "inTerminal" | "path") => {
    if (dropQuestion?.step !== "action") return;
    if (rememberDrop) setSetting(terminalSetting, { ...getSetting(terminalSetting), remoteFileDrop: action });
    setDropQuestion(null);
    if (action === "upload") uploadDropped(dropQuestion.paths);
    else if (action === "inTerminal") void uploadInTerminal(dropQuestion.paths);
    else void typePaths(dropQuestion.paths);
  };
  const chooseDropDirectory = (directory: string | null) => {
    if (dropQuestion?.step !== "destination") return;
    setDropQuestion(null);
    void upload(dropQuestion.paths, directory);
  };
  const displayNameRef = useRef(displayHost.name);
  const onStatusChangeRef = useRef(onStatusChange);
  const onCwdRef = useRef(onCwd);
  const onTerminalRef = useRef(onTerminal);
  const onEndedRef = useRef(onEnded);
  const onDurableRef = useRef(onDurable);
  // Read when the Terminal opens; the pane saves what the Terminal reports later.
  const durableRef = useRef(durable);
  const tmuxSessionRef = useRef(tmuxSession);
  useEffect(() => {
    displayNameRef.current = displayHost.name;
    onStatusChangeRef.current = onStatusChange;
    onCwdRef.current = onCwd;
    onTerminalRef.current = onTerminal;
    onEndedRef.current = onEnded;
    onDurableRef.current = onDurable;
    durableRef.current = durable;
    tmuxSessionRef.current = tmuxSession;
  });

  // A sign-in question waiting in a background tab shows on the tab.
  const waiting = pending !== null;
  useEffect(() => {
    paneSignals.needsInput(paneId, waiting);
    return () => paneSignals.needsInput(paneId, false);
  }, [paneId, waiting]);

  const open = useCallback<OpenTerminal>(
    async (size, onEvent, signal, resume) => {
      // Strict Mode detaches the first development mount before it can open a shell.
      await Promise.resolve();
      signal.throwIfAborted();
      let opening = true;
      let exited = false;
      let down = false;
      const handleEvent: Parameters<OpenTerminal>[1] = (event) => {
        if (signal.aborted) return;
        if (event.type === "cwd") onCwdRef.current?.(event.path);
        if (event.type === "durable") onDurableRef.current?.(event.durable);
        if (event.type === "health") connectionHealths.report(paneId, host.id, event.health);
        if (event.type === "environmentRefused") record({ at: Date.now(), type: "environmentRefused", names: event.names });
        if (event.type === "x11Unavailable") record({ at: Date.now(), type: "x11Unavailable", problem: event.problem });
        if (event.type === "exit") {
          connectionHealths.clear(paneId);
          exited = true;
          // Its shell is gone: the pane starts a new one next time.
          onDurableRef.current?.(undefined, true);
        }
        onEvent(event);
        if (event.type !== "connection") return;
        const state = event.state;
        // A new or resumed Connection starts out normal; its health follows.
        if (isUp(state)) connectionHealths.report(paneId, host.id, "normal");
        else connectionHealths.clear(paneId);
        setConnected(isUp(state));
        // A new Connection may reach a Host set up differently: ask again.
        if (!isUp(state)) trzCheck.current = null;
        if (!isUp(state)) {
          // A Durable Terminal comes back to the same shell, in the same directory.
          if (!durableRef.current) terminalCwds.resetReport(paneId);
          setDropQuestion(null);
        }
        if (state.state === "disconnected" && state.reportReconnectFailure) {
          notifySystem({ category: "reconnect" }, (t) => ({
            title: t("notifications.reconnect.title"),
            body: t("notifications.reconnect.body", { host: displayNameRef.current }),
          }));
        }
        if (state.state === "disconnected") onEndedRef.current?.({ type: "connectionLost" });
        onStatusChangeRef.current?.(
          statusAfterDrop[state.state],
          state.state === "reconnecting" ? { attempt: state.attempt, attempts: state.attempts } : undefined,
        );
      };
      const ask = (prompt: ConnectPrompt) => new Promise<PromptAnswer>((resolve) => {
        if (signal.aborted) {
          resolve(refusal(prompt));
          return;
        }
        record({ at: Date.now(), type: "prompt", prompt });
        const cancel = () => {
          setPending((current) => current?.prompt.id === prompt.id ? null : current);
          record(promptAnswered(prompt, refusal(prompt), Date.now()));
          resolve(refusal(prompt));
        };
        signal.addEventListener("abort", cancel, { once: true });
        setPending({
          prompt,
          resolve: (answer) => {
            signal.removeEventListener("abort", cancel);
            record(promptAnswered(prompt, answer, Date.now()));
            resolve(answer);
          },
        });
      });
      const updates: Parameters<typeof connectPromptChannel>[1] = {
        onProgress(progress) {
          if (signal.aborted || exited) return;
          record({ at: Date.now(), type: "progress", progress });
          const observed = { ...progress, receivedAt: performance.now() };
          if (opening) setSteps((previous) => updateConnectionSteps(previous, observed));
          else setRecovery((current) => current?.state.state === "reconnecting"
            ? { ...current, steps: updateConnectionSteps(current.steps, observed) }
            : current);
        },
        onReconnect(state) {
          if (signal.aborted || exited) return;
          opening = false;
          // A drop ends the Connection the details were about: they start over with it.
          record({ at: Date.now(), type: "connection", state }, !down && !isUp(state));
          down = !isUp(state);
          setRecovery((current) => {
            if (isUp(state)) return null;
            return { state, steps: state.state === "reconnecting" ? [] : current?.steps ?? [] };
          });
        },
      };
      const moved = incomingPane(paneId);
      if (moved) {
        await stageMovedTerminal(moved.id, moved.offset, handleEvent, connectPromptChannel(ask, updates));
        opening = false;
        onSavedHost.current = savedHostTerminal === true;
        return moved.id;
      }
      const registered = await openRemoteTerminal(
        host.id, size, handleEvent, ask, updates, initialCwd, expectedTarget, resume ?? durableRef.current,
        tmuxSessionRef.current,
      ).finally(() => {
        opening = false;
      });
      onSavedHost.current = registered.savedHost;
      return registered.id;
    },
    [host.id, initialCwd, expectedTarget, paneId, savedHostTerminal, record],
  );
  const reconnect = useCallback(() => {
    if (terminalId.current !== null) void reconnectTerminal(terminalId.current);
  }, []);
  const health = usePaneHealth(paneId);
  useEffect(() => () => connectionHealths.clear(paneId), [paneId]);
  // Asked first when the Connection carries more than this Terminal.
  const [disconnectQuestion, setDisconnectQuestion] = useState<{ id: TerminalId; impact: DisconnectImpact } | null>(null);
  const disconnect = useCallback(() => {
    const id = terminalId.current;
    if (id === null) return;
    void disconnectImpact(id).then((impact) => {
      if (disconnectDropsMore(impact)) setDisconnectQuestion({ id, impact });
      else return disconnectTerminal(id);
    }).catch(() => undefined);
  }, []);
  const onOpenError = useCallback(
    (e: unknown) => {
      const error = readCommandError(e);
      setError(error);
      record({ at: Date.now(), type: "error", error });
      setSteps((previous) => previous.map((step) => step.status === "running"
        ? { ...step, status: "failed", elapsedMs: step.elapsedMs + Math.max(0, performance.now() - step.receivedAt) }
        : step));
      onStatusChange?.("disconnected");
    },
    [onStatusChange, record],
  );

  const connectionDetails = () => {
    const hopIds = new Set(details.flatMap((detail) => detail.type === "progress" ? [detail.progress.hostId] : []));
    const addresses = hostsStore.getState().tree.hosts.filter((hop) => hopIds.has(hop.id)).map((hop) => hop.address);
    return formatConnectionDetails(details, { host: { ...host, name: displayHost.name }, privacyMode, t, addresses });
  };

  const retry = () => {
    setSteps([]);
    setDetails([]);
    setError(null);
    onStatusChange?.("connecting");
  };

  // A connect error's fixes change the saved Host it names (maybe a Jump host); none for a Temporary Host.
  const fixHost = typeof error?.details?.hostId === "string"
    ? hostsStore.getState().tree.hosts.find((saved) => saved.id === error.details?.hostId && !isTemporaryHost(saved))
    : undefined;
  const fixes: ConnectErrorFixes | undefined = fixHost && {
    allowLegacyAlgorithms: (id) => {
      hostsStore.getState().allowLegacyAlgorithms(id).then(retry, (e: unknown) => setError(readCommandError(e)));
    },
    chooseKey: () => onEditHost(fixHost, "key"),
  };

  return (
    <div ref={dropTarget} className="relative h-full">
      {!error && (
        // Keep the measured grid and its buffered output ready for the shell.
        <div className={opened ? "h-full" : "invisible h-full"} inert={!opened}>
          <TerminalSurface
            paneId={paneId}
            host={transferHost(host)}
            open={open}
            onOpenError={onOpenError}
            onOpened={(id) => {
              terminalId.current = id;
              trzCheck.current = null;
              onTerminalRef.current?.(id, onSavedHost.current);
              if (onSavedHost.current && shellTitle.current) {
                void setTerminalTitle(id, shellTitle.current).catch(() => undefined);
              }
              setOpened(true);
              setConnected(true);
              connectionHealths.report(paneId, host.id, "normal");
              onStatusChange?.("connected");
            }}
            onExit={(code) => {
              onEndedRef.current?.({ type: "exit", code });
              connectionHealths.clear(paneId);
              terminalId.current = null;
              setOpened(true);
              setConnected(false);
              terminalCwds.resetReport(paneId);
              setDropQuestion(null);
              onTerminalRef.current?.(null, false);
              setRecovery(null);
              setDetails([]);
              onStatusChange?.("disconnected");
            }}
            label={displayHost.name}
            active={active && opened}
            visible={visible && opened}
            colorScheme={host.terminalScheme}
            backspace={host.terminalBackspace}
            altKey={host.altKey}
            idleKeepalive={host.idleKeepaliveSeconds !== undefined}
            historyHostId={temporary ? undefined : host.id}
            typeRef={typeRef}
            uploadRef={uploadRef}
            durable={durable}
            savesScreen={!temporary}
            onTmux={(change) => {
              if (change.type === "view") {
                inTmux.current = change.active;
                setDropQuestion(null);
              }
              onTmux?.(change);
            }}
            onTitleChange={(title) => {
              const updated = shellTitle.current !== title;
              shellTitle.current = title;
              if (updated && onSavedHost.current && terminalId.current !== null) {
                void setTerminalTitle(terminalId.current, title).catch(() => undefined);
              }
              onTitleChange?.(title);
            }}
          />
        </div>
      )}
      {!opened && (
        <ConnectionView host={displayHost} steps={steps} error={error} onRetry={retry} onEditHost={temporary ? undefined : () => onEditHost()} onClose={onClose}
          fixes={fixes}
          details={connectionDetails} addresses={[host.address]} />
      )}
      {opened && !recovery && connected && health !== "normal" && (
        <ConnectionHealthBanner health={health} onDisconnect={disconnect} />
      )}
      {disconnectQuestion && (
        <DisconnectQuestion host={displayHost.name} impact={disconnectQuestion.impact}
          onCancel={() => setDisconnectQuestion(null)}
          onDisconnect={() => {
            setDisconnectQuestion(null);
            void disconnectTerminal(disconnectQuestion.id).catch(() => undefined);
          }} />
      )}
      {opened && recovery && (
        <DisconnectedOverlay host={displayHost} state={recovery.state} steps={recovery.steps} onReconnect={reconnect}
          details={connectionDetails} addresses={[host.address]} />
      )}
      {drop.over && <span aria-hidden className="ring-primary pointer-events-none absolute inset-1 z-10 rounded-md ring-2 ring-inset" />}
      <Dialog open={visible && connected && dropQuestion !== null} onOpenChange={(open) => !open && setDropQuestion(null)}>
        {dropQuestion?.step === "action" && (
          <DialogContent showCloseButton={false}>
            <DialogHeader>
              <DialogTitle>{t(dropQuestion.tmux ? "terminal.fileDrop.tmuxTitle" : "terminal.fileDrop.actionTitle")}</DialogTitle>
              <DialogDescription>
                {t(dropQuestion.tmux ? "terminal.fileDrop.tmuxBody"
                  : dropQuestion.inTerminal ? "terminal.fileDrop.actionBodyInTerminal" : "terminal.fileDrop.actionBody",
                { host: displayHost.name })}
              </DialogDescription>
            </DialogHeader>
            {/* In tmux view uploading is the only choice: nothing to remember. */}
            {!dropQuestion.tmux && (
              <div className="flex items-center gap-2">
                <Checkbox id={`${paneId}-drop-remember`} checked={rememberDrop} onCheckedChange={(next) => setRememberDrop(next === true)} />
                <Label htmlFor={`${paneId}-drop-remember`} className="text-xs font-normal">{t("terminal.fileDrop.remember")}</Label>
              </div>
            )}
            <DialogFooter>
              <Button variant="outline" autoFocus onClick={() => setDropQuestion(null)}>{t("terminal.fileDrop.cancel")}</Button>
              {!dropQuestion.tmux && (
                <Button variant="outline" onClick={() => chooseDropAction("path")}>{t("terminal.fileDrop.typePaths")}</Button>
              )}
              {dropQuestion.inTerminal && (
                <Button variant="outline" onClick={() => chooseDropAction("inTerminal")}>{t("terminal.fileDrop.inTerminal")}</Button>
              )}
              <Button onClick={() => chooseDropAction("upload")}>{t("terminal.fileDrop.upload")}</Button>
            </DialogFooter>
          </DialogContent>
        )}
        {dropQuestion?.step === "destination" && (
          <DialogContent showCloseButton={false}>
            <DialogHeader>
              <DialogTitle>{t("terminal.fileDrop.destinationTitle")}</DialogTitle>
              <DialogDescription>{t("terminal.fileDrop.destinationBody", { host: displayHost.name })}</DialogDescription>
            </DialogHeader>
            {dropQuestion.panelPath !== null && (
              <p className="bg-muted rounded-md border px-3 py-2 font-mono text-xs break-all">{dropQuestion.panelPath}</p>
            )}
            <DialogFooter>
              <Button variant="outline" autoFocus onClick={() => setDropQuestion(null)}>{t("terminal.fileDrop.cancel")}</Button>
              <Button variant="outline" disabled={dropQuestion.panelPath === null}
                onClick={() => chooseDropDirectory(dropQuestion.panelPath)}>{t("terminal.fileDrop.filePanel")}</Button>
              <Button onClick={() => chooseDropDirectory(null)}>{t("terminal.fileDrop.home")}</Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
      {pending && (
        <ConnectPromptDialog
          prompt={pending.prompt}
          open={showPrompts}
          hideCredentialSaving={temporary}
          onAnswer={(answer) => {
            setPending(null);
            pending.resolve(answer);
          }}
        />
      )}
    </div>
  );
}
