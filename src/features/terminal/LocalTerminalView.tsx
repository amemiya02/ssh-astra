import type { Terminal as XTerm } from "@xterm/xterm";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { showToast } from "@/features/toasts/toastStore";
import { useOsFileDrop } from "@/features/transfers/use-os-file-drop";
import { BroadcastPaneContext, isBroadcastRecipient } from "@/features/workspace/broadcast";
import { paneSignals } from "@/features/workspace/pane-signals";
import { TabActivityContext } from "@/features/workspace/tab-activity";
import { incomingPane, movedTerminalReady, movingSourcePane, receiveMoveFence, registerMovableTerminal, restoreTerminalScreen } from "@/features/workspace/tab-window-move";
import { currentPlatform } from "@/features/workspace/shortcuts";
import { openLocalPath, probeLocalPaths, revealLocalPath } from "@/lib/ipc/files";
import { stageMovedTerminal } from "@/lib/ipc/windows";
import {
  closeTerminal,
  openLocalTerminal,
  resolveWslPaths,
  resizeTerminal,
  saveClipboardImage,
  writeTerminal,
  type TerminalEvent,
  type TerminalId,
} from "@/lib/ipc/terminal";
import { getSetting } from "@/lib/storage";
import { quoteDroppedPaths } from "./dropped-paths";
import { XtermView, type TerminalBrowse } from "./XtermView";
import { refuseBrowseInput } from "./browse-mode";
import { PathLinkTooltip } from "./PathLinkTooltip";
import { createPathProbe } from "./path-probe";
import type { TerminalLinks } from "./link-click";
import { attachPathLinks, type PathLinkTarget } from "./xterm-path-links";
import { createOutputWatch } from "./step-run";
import { terminalPasteInput } from "./terminal-input";
import { watchTerminalProgress } from "./terminal-progress";
import { terminalOutputs } from "./terminal-outputs";
import { trackOutputAcks } from "./output-acks";
import { mergeOutput, type OutputMerger } from "./output-merge";
import type { OutputTimes } from "./output-times";
import { coalesceResizes } from "./terminal-resize";
import { terminalSetting } from "./terminal-prefs";
import { notifyTrigger, watchTerminalBell } from "./terminal-notifications";
import { looksLikeSecretPrompt, triggerSendApprovals, triggerSendInput } from "./trigger-send";
import { registerBroadcastWriter } from "./xterm-broadcast";
import { triggerSetting, type Trigger, type TriggerAction } from "./triggers";
import { attachTriggers } from "./xterm-triggers";
import { restoreSavedScreen, saveScreenWhenIdle, savedScreens } from "./screen-history";

const dim = (text: string) => `\x1b[2m${text}\x1b[0m`;

interface LocalTerminalViewProps {
  /** Whether this is the focused pane of the shown tab. Becoming active refits and focuses it. */
  active?: boolean;
  /** Non-focused splits in the shown tab can also receive dropped files. */
  visible?: boolean;
  initialCwd?: string;
  shellId?: string;
  onCwd?(cwd: string): void;
  /** The shell ended; `code` is its exit code, `null` when it was not available. */
  onExit?(code: number | null): void;
  /** The shell set a window title (OSC 0/2); an empty string clears it. */
  onTitleChange?(title: string): void;
}

/**
 * A Local terminal: an `XtermView` wired to a LocalPty in the Rust backend.
 * Stays mounted while its tab is hidden. When the shell exits or cannot start,
 * Enter starts a new one in the same tab.
 */
export function LocalTerminalView({ active = true, visible = active, initialCwd, shellId, onCwd, onExit, onTitleChange }: LocalTerminalViewProps) {
  const { t } = useTranslation();
  const [shellFallback, setShellFallback] = useState(false);
  const [running, setRunning] = useState(false);
  const [pathLink, setPathLink] = useState<PathLinkTarget>();
  const dropTarget = useRef<HTMLDivElement>(null);
  const pasteDroppedPaths = useRef<((paths: string[]) => Promise<void>) | null>(null);
  const imagePasteRef = useRef<(() => Promise<void>) | null>(null);
  const drop = useOsFileDrop(dropTarget, visible && running, (paths) => { void pasteDroppedPaths.current?.(paths); });
  const { broadcast, tabId, paneId } = useContext(BroadcastPaneContext) ?? {};
  const { activity, tabId: activityTabId } = useContext(TabActivityContext) ?? {};
  // Read through refs so a language change or a new callback never recreates the Terminal.
  const tRef = useRef(t);
  const onTitleChangeRef = useRef(onTitleChange);
  const onCwdRef = useRef(onCwd);
  const onExitRef = useRef(onExit);
  const initialCwdRef = useRef(initialCwd);
  // A pane dragged into another tab keeps its Terminal: Broadcast and tab activity read its tab now.
  const tabIdRef = useRef(tabId);
  const activityTabRef = useRef(activityTabId);

  useEffect(() => {
    tRef.current = t;
    onTitleChangeRef.current = onTitleChange;
    onCwdRef.current = onCwd;
    onExitRef.current = onExit;
    tabIdRef.current = tabId;
    activityTabRef.current = activityTabId;
  });

  const attach = useCallback((xterm: XTerm, links: TerminalLinks, browse: TerminalBrowse, _paste: unknown, times?: OutputTimes) => {
    let id: TerminalId | undefined;
    let disposed = false;
    const lifetime = new AbortController();
    let unregisterMove: (() => void) | undefined;
    let lastCwd = initialCwdRef.current;
    let fallback = false;
    const resizes = coalesceResizes(resizeTerminal);
    let unregisterWriter: (() => void) | undefined;
    let releaseOutput: (() => void) | undefined;
    let screenOutput: OutputMerger | undefined;
    /** The output offset the current shell's screen has reached. */
    let screenOffset = () => 0;
    // ConPTY can ask xterm for its cursor position before the open call returns an id.
    let pendingInput = "";
    /** No shell attached: the next Enter starts one. */
    let waitingForRestart = false;
    const size = () => ({ cols: xterm.cols, rows: xterm.rows });
    // A click shows the path in the file manager; the alternate click opens it.
    const pathLinks = attachPathLinks(xterm, {
      reportedDirectory: () => lastCwd,
      probe: createPathProbe(probeLocalPaths),
      activate: (target, alternate) => {
        setPathLink(undefined);
        void (alternate ? openLocalPath(target.path) : revealLocalPath(target.path))
          .catch(() => showToast((t) => t("terminal.pathLink.failed"), "error"));
      },
      hover: setPathLink,
      links,
      linkOpen: () => getSetting(terminalSetting).linkOpen,
      mac: currentPlatform() === "mac",
    });

    // Only Triggers for every Terminal apply: a Local terminal has no Host or Tags.
    const triggers = attachTriggers(xterm, {
      triggers: () => getSetting(triggerSetting).rules,
      target: () => ({}),
      onFire: (trigger, line) => {
        if (trigger.action.type === "send") void sendFromTrigger(trigger, trigger.action, line);
        const activityTabId = activityTabRef.current;
        if (trigger.action.type !== "notify" || !activity || activityTabId === undefined) return;
        notifyTrigger(tRef.current("tabs.localTerminal"), trigger.name, line, { id: activityTabId, ...activity.notification(activityTabId) });
      },
    });
    // Only this Terminal's own running shell on the normal screen, never a Broadcast or a password prompt.
    const canTriggerSend = () => id !== undefined && !disposed && !browse.active && xterm.buffer.active.type === "normal" &&
      (paneId === undefined || (!movingSourcePane(paneId) && !(broadcast && isBroadcastRecipient(broadcast.store.getState(), paneId))));
    const sendFromTrigger = async (trigger: Trigger, action: Extract<TriggerAction, { type: "send" }>, line: string) => {
      if (looksLikeSecretPrompt(line) || !canTriggerSend()) return;
      const source = id;
      // All Local terminals share one answer; they have no Command history to keep the text out of.
      const allowed = await triggerSendApprovals.ask(trigger, { key: "local", label: tRef.current("tabs.localTerminal") });
      if (!allowed || !canTriggerSend() || id !== source) return;
      const bracketed = xterm.modes.bracketedPasteMode && !xterm.options.ignoreBracketedPasteMode;
      await writeTerminal(source!, triggerSendInput(action, { bracketed, atShellPrompt: false })).catch(() => undefined);
    };

    const offerRestart = () => {
      pasteDroppedPaths.current = null;
      imagePasteRef.current = null;
      setRunning(false);
      unregisterWriter?.();
      unregisterWriter = undefined;
      unregisterMove?.();
      unregisterMove = undefined;
      releaseOutput?.();
      releaseOutput = undefined;
      screenOutput?.dispose();
      screenOutput = undefined;
      id = undefined;
      resizes.detach();
      pendingInput = "";
      waitingForRestart = true;
      xterm.options.cursorBlink = false;
      xterm.write(`${dim(tRef.current("terminal.pressEnterToRestart"))}\r\n`);
      onTitleChangeRef.current?.("");
    };

    const start = (cwd?: string, moved?: ReturnType<typeof incomingPane>) => {
      // A restarted shell replaces the one that ended: a running Broadcast keeps it out until it rejoins.
      const newShell = waitingForRestart;
      waitingForRestart = false;
      xterm.options.cursorBlink = true;
      // The exit message can arrive before the open call resolves; this shell must not be adopted then.
      let exited = false;
      const acks = trackOutputAcks(moved?.offset);
      screenOffset = acks.offset;
      const outputWatch = createOutputWatch();
      const merged = mergeOutput((data) => {
        outputWatch.feed(data);
        const bytes = data.byteLength;
        xterm.write(data, () => acks.written(bytes));
      });
      screenOutput = merged;
      const output = paneId === undefined ? undefined : terminalOutputs.track(paneId);
      releaseOutput = output?.close;
      if (moved?.log) output?.status("log", { state: "active" });
      if (moved?.recording) output?.status("recording", { state: "active" });
      const onEvent = (event: TerminalEvent) => {
        if (disposed || exited) return;
        if (event.type === "output") {
          const activityTabId = activityTabRef.current;
          if (activityTabId !== undefined && event.data.length > 0) activity?.output(activityTabId);
          merged.push(event.data);
          return;
        }
        // Whatever follows output acts on the screen once that output is on it.
        merged.flush();
        if (event.type === "outputTime") {
          times?.arrived(event.at);
          return;
        }
        if (event.type === "moveFence") {
          if (paneId !== undefined) receiveMoveFence(paneId, event.token);
          return;
        }
        if (event.type === "cwd") {
          lastCwd = event.path;
          onCwdRef.current?.(event.path);
          return;
        }
        if (event.type === "localShellFallback") {
          fallback = true;
          setShellFallback(true);
          return;
        }
        if (event.type === "terminalLog" || event.type === "recording") {
          output?.status(event.type === "terminalLog" ? "log" : "recording", event.status);
          return;
        }
        // Local terminals have no Connection and no ShellIntegration.
        if (event.type !== "exit") return;
        exited = true;
        acks.detach();
        if (id !== undefined) void closeTerminal(id).catch(() => undefined);
        const message =
          event.code === null
            ? tRef.current("terminal.exitedUnknown")
            : tRef.current("terminal.exited", { code: event.code });
        xterm.write(`\r\n${dim(message)}\r\n`);
        offerRestart();
        onExitRef.current?.(event.code);
      };
      const open = async () => {
        if (!moved?.local) {
          // After a restart: the screen it had, then the new shell.
          if (paneId !== undefined && savedScreens.restoring(paneId)) {
            const saved = await savedScreens.take(paneId);
            lifetime.signal.throwIfAborted();
            if (saved) {
              await restoreSavedScreen(xterm, saved, lifetime.signal, {
                triggers, newShell: tRef.current("terminal.restoredScreen"),
              });
            }
          }
          return openLocalTerminal(size(), onEvent, cwd, shellId ?? getSetting(terminalSetting).localShell ?? undefined);
        }
        await Promise.resolve();
        lifetime.signal.throwIfAborted();
        // The moved screen already ran its Triggers in the other Window.
        triggers.suspend();
        try {
          await restoreTerminalScreen(xterm, moved, lifetime.signal);
        } finally {
          triggers.resume();
        }
        await stageMovedTerminal(moved.id, moved.offset, onEvent);
        fallback = moved.local.shellFallback;
        setShellFallback(fallback);
        lastCwd = moved.cwd;
        if (lastCwd !== undefined) onCwdRef.current?.(lastCwd);
        return { id: moved.id, shellProgram: moved.local.shellProgram, wslDistribution: moved.local.wslDistribution };
      };
      void open().then(
        ({ id: opened, shellProgram, wslDistribution }) => {
          if (disposed || exited) {
            void closeTerminal(opened);
            return;
          }
          id = opened;
          acks.attach(opened);
          if (paneId !== undefined) savedScreens.done(paneId);
          const isCurrent = () => !disposed && !exited && id === opened;
          const pastePaths = async (paths: string[]) => {
            if (!isCurrent()) return;
            if (browse.active) {
              refuseBrowseInput();
              return;
            }
            const input = wslDistribution ? await resolveWslPaths(wslDistribution, paths) : { shellProgram, paths };
            if (!isCurrent() || (paneId !== undefined && movingSourcePane(paneId))) return;
            const text = input && quoteDroppedPaths(input.shellProgram, input.paths);
            if (text === null) throw new Error("Cannot quote these paths for the shell");
            const bracketed = xterm.modes.bracketedPasteMode && !xterm.options.ignoreBracketedPasteMode;
            await writeTerminal(opened, terminalPasteInput(text, bracketed, false));
          };
          pasteDroppedPaths.current = async (paths) => {
            try {
              await pastePaths(paths);
            } catch {
              if (isCurrent()) showToast((t) => t("terminal.fileDrop.pasteFailed"), "error");
            }
          };
          imagePasteRef.current = async () => {
            const path = await saveClipboardImage(opened);
            if (path !== null) await pastePaths([path]);
          };
          setRunning(true);
          output?.attach(opened);
          if (pendingInput) {
            void writeTerminal(opened, pendingInput);
            pendingInput = "";
          }
          const tabId = tabIdRef.current;
          if (broadcast && tabId !== undefined && paneId !== undefined) {
            unregisterWriter = registerBroadcastWriter(broadcast, xterm, {
              tabId, paneId, newShell,
              write: (data) => browse.active ? undefined : writeTerminal(opened, data),
              // Inside WSL the shell is not the program the app started, so it has no known rules.
              details: {
                shell: wslDistribution ? undefined : shellProgram, cwd: () => lastCwd, selection: () => xterm.getSelection(),
                watchOutput: outputWatch.watch,
              },
            });
          }
          if (paneId !== undefined) {
            unregisterMove = registerMovableTerminal(paneId, opened, xterm, () => ({
              offset: acks.offset(),
              cwd: lastCwd,
              local: { shellProgram, wslDistribution, shellFallback: fallback },
            }));
          }
          // Catch up on any resize that happened while the shell was starting.
          if (moved && paneId !== undefined) {
            void movedTerminalReady(paneId)?.then(() => {
              if (isCurrent()) resizes.attach(opened, size());
            });
          } else resizes.attach(opened, size());
        },
        (error: unknown) => {
          if (disposed || exited) return;
          merged.flush();
          const detail =
            typeof error === "object" && error && "message" in error ? String(error.message) : String(error);
          xterm.write(`\x1b[31m${tRef.current("terminal.failedToStart")}\x1b[0m\r\n`);
          xterm.write(`${dim(tRef.current("terminal.failureDetail", { message: detail }))}\r\n`);
          offerRestart();
        },
      );
    };

    const onData = xterm.onData((data) => {
      if (id !== undefined) void writeTerminal(id, data);
      else if (!waitingForRestart) pendingInput += data;
      else if (data === "\r") {
        fallback = false;
        setShellFallback(false);
        xterm.write("\r\n");
        start();
      }
    });
    const onResize = xterm.onResize(({ cols, rows }) => resizes.request({ cols, rows }));
    const stopBell = watchTerminalBell(xterm, () => {
      const activityTabId = activityTabRef.current;
      if (activityTabId !== undefined) activity?.bell(activityTabId);
    });
    const onBufferChange = xterm.buffer.onBufferChange((buffer) => {
      if (paneId !== undefined) paneSignals.alternateScreen(paneId, buffer.type === "alternate");
    });
    const stopProgress = paneId === undefined
      ? undefined
      : watchTerminalProgress(xterm, (progress) => paneSignals.progress(paneId, progress));
    start(initialCwdRef.current, paneId === undefined ? undefined : incomingPane(paneId));
    const screenSaver = paneId === undefined ? undefined : saveScreenWhenIdle(xterm, {
      paneId,
      canSave: () => id !== undefined && !disposed && !movingSourcePane(paneId),
      terminal: () => ({ id, durable: false }),
      offset: () => screenOffset(),
    });

    return () => {
      disposed = true;
      screenSaver?.dispose();
      pathLinks.dispose();
      triggers.dispose();
      setPathLink(undefined);
      stopProgress?.();
      if (paneId !== undefined) {
        paneSignals.progress(paneId, null);
        paneSignals.alternateScreen(paneId, false);
      }
      lifetime.abort();
      unregisterMove?.();
      pasteDroppedPaths.current = null;
      imagePasteRef.current = null;
      releaseOutput?.();
      screenOutput?.dispose();
      unregisterWriter?.();
      pendingInput = "";
      onData.dispose();
      onResize.dispose();
      resizes.detach();
      stopBell();
      onBufferChange.dispose();
      if (id !== undefined) void closeTerminal(id);
    };
  }, [activity, broadcast, paneId, shellId]);

  return (
    <div ref={dropTarget} className="relative flex h-full min-h-0 flex-col">
      {shellFallback && (
        <p role="status" className="bg-surface text-foreground shrink-0 border-b px-3 py-1.5 text-xs">
          {t("terminal.localShell.fallback")}
        </p>
      )}
      <div className="min-h-0 flex-1">
        <XtermView active={active} visible={visible} onTitleChange={onTitleChange} imagePasteRef={imagePasteRef} attach={attach} outputTimes>
          {pathLink && active && <PathLinkTooltip target={pathLink} remote={false} mac={currentPlatform() === "mac"} />}
        </XtermView>
      </div>
      {drop.over && <span aria-hidden className="ring-primary pointer-events-none absolute inset-1 z-10 rounded-md ring-2 ring-inset" />}
    </div>
  );
}
