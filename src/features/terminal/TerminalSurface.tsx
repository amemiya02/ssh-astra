import type { Terminal as XTerm } from "@xterm/xterm";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { dismissAgentReview, invalidateAgentReview, openAgentReview } from "@/features/agent/agent-review";
import { Button } from "@/components/ui/button";
import { notifySystem } from "@/features/notifications/system-notifications";
import { copyTextWithToast } from "@/features/toasts/copyFeedback";
import { BroadcastPaneContext, broadcastTypesInto, isBroadcastRecipient } from "@/features/workspace/broadcast";
import type { TerminalCommand } from "@/features/workspace/shortcuts";
import { paneSignals } from "@/features/workspace/pane-signals";
import { directoryVisits } from "@/features/files/recent-directories";
import { TabActivityContext } from "@/features/workspace/tab-activity";
import {
  incomingPane,
  movedTerminalReady,
  movingSourcePane,
  quietScreen,
  receiveMoveFence,
  registerMovableTerminal,
  restoreTerminalScreen,
} from "@/features/workspace/tab-window-move";
import { fileBrowsers } from "@/features/files/fileBrowsers";
import { hostsStore } from "@/features/hosts/hostsStore";
import { openPathInFilePanel } from "@/features/files/terminalPathLinks";
import { terminalCwds } from "@/features/files/terminalCwds";
import { showFilePanel } from "@/features/shell/file-panel-dock";
import { currentPlatform } from "@/features/workspace/shortcuts";
import { e2eHooks } from "@/lib/e2e";
import { probeRemotePaths } from "@/lib/ipc/files";
import type { AltKey, HostId, TerminalBackspace } from "@/lib/ipc/hosts";
import { eraseInput } from "./host-keys";
import { createTmuxView, tmuxViews, type TmuxWorkspaceChange } from "@/features/tmux/tmux-view";
import {
  acknowledgeTerminalOutput,
  answerAgentScreen,
  answerDownloadQuestion,
  answerTransferQuestion,
  closeTerminal,
  isUp,
  pickInTerminalUploads,
  pickTerminalOutputDirectory,
  resizeTerminal,
  saveClipboardImage,
  setTerminalBroadcasting,
  setTerminalBrowsing,
  tmuxAction,
  tmuxCommand,
  tmuxHistory,
  uploadAtPrompt,
  writeTerminal,
  type DurableTerminalAttach,
  type DurableTerminalRef,
  type TerminalEvent,
  type TerminalId,
  type TerminalSize,
} from "@/lib/ipc/terminal";
import { openExternalUrl } from "@/lib/ipc/system";
import type { TransferHost } from "@/lib/ipc/transfers";
import { getSetting, watchSetting } from "@/lib/storage";
import { useTheme } from "@/theme/theme-context";
import { commandMarkColors } from "@/theme/terminal-themes";
import { readAgentScreen } from "./agent-screen";
import { attachCommandDecorations, type CommandDecorations } from "./command-decorations";
import { attachCommandFolds } from "./command-folds";
import { commandFix, type CommandFix } from "./command-fixes";
import { CommandFixPrompt } from "./CommandFixPrompt";
import { DownloadAcceptDialog } from "./DownloadAcceptDialog";
import { attachCommandMarks, type CommandMark, type CommandMarks } from "./command-marks";
import { CommandMarkMenu, type CommandFolds } from "./CommandMarkMenu";
import { commandOutlines } from "./command-outline";
import { CommandMarkTooltip } from "./CommandMarkTooltip";
import { quoteDroppedPaths } from "./dropped-paths";
import { paneTypings, planPaneTyping, type PaneTyped, type PaneTypingKind } from "./pane-typing";
import { createOutputWatch } from "./step-run";
import { terminalPasteInput } from "./terminal-input";
import { XtermView, type TerminalBrowse } from "./XtermView";
import { browseModes, refuseBrowseInput } from "./browse-mode";
import { PathLinkTooltip } from "./PathLinkTooltip";
import { createPathProbe } from "./path-probe";
import type { TerminalLinks } from "./link-click";
import { attachPathLinks, type PathLinkTarget } from "./xterm-path-links";
import { shellIntegration, shellIntegrationUnavailable, useShellIntegration, type TrackedShell } from "./shellIntegration";
import { attachStickyCommand } from "./sticky-command";
import { attachCommandRange, type CommandRange } from "./command-range";
import { trackShellPromptInput } from "./shell-prompt-input";
import { terminalOutputs } from "./terminal-outputs";
import { trackOutputAcks } from "./output-acks";
import { mergeOutput } from "./output-merge";
import type { OutputTimes } from "./output-times";
import { RECONNECT_RESET } from "./reconnect-reset";
import { coalesceResizes } from "./terminal-resize";
import { notifyCommandFinished, notifyNewOutput, notifyTrigger, watchTerminalBell, watchTerminalNotifications } from "./terminal-notifications";
import { watchTerminalProgress } from "./terminal-progress";
import { isBracketedPaste } from "./xterm-helpers";
import { TerminalCompletionList } from "./TerminalCompletionList";
import { cursorCell, trackTerminalCompletion, type CellRect, type CompletionView } from "./terminal-completion";
import { terminalSetting } from "./terminal-prefs";
import { looksLikeSecretPrompt, triggerSendApprovals, triggerSendInput } from "./trigger-send";
import { registerBroadcastWriter } from "./xterm-broadcast";
import { triggerSetting, type Trigger, type TriggerAction } from "./triggers";
import { echoLatencies } from "./echo-latency";
import { attachHistorySuggestions } from "./xterm-history-suggestions";
import { attachLocalEcho } from "./xterm-local-echo";
import { attachTriggers } from "./xterm-triggers";
import { durableClose } from "./durable-close";
import { restoreSavedScreen, saveScreenWhenIdle, savedScreens } from "./screen-history";
import { RerunQuestionDialog } from "./RerunQuestionDialog";

/** Runs a Command mark shortcut; false leaves the key to the program. */
function runCommandMarkShortcut(marks: CommandMarks, shortcut: TerminalCommand): boolean {
  switch (shortcut) {
    case "previousCommand": return marks.jump("previous");
    case "nextCommand": return marks.jump("next");
    case "selectToPreviousCommand": return marks.jump("previous", true);
    case "selectToNextCommand": return marks.jump("next", true);
    case "selectCommandOutput": return marks.selectOutput();
    case "copyCommandOutput": {
      const output = marks.lastOutput();
      if (output === undefined) return false;
      void copyTextWithToast(output).catch(() => undefined);
      return true;
    }
    default: return false;
  }
}

/** How an In-terminal upload of dropped files went: typed, or why not (browse mode refuses it itself). */
export type InTerminalUpload = "started" | "notAtPrompt" | "broadcasting" | "refused";

export type OpenTerminal = (
  size: TerminalSize,
  onEvent: (event: TerminalEvent) => void,
  signal: AbortSignal,
  /** Attach to the pane's Durable Terminal from the end of the saved screen shown. */
  resume?: DurableTerminalAttach,
) => Promise<TerminalId>;

interface Props {
  paneId: string;
  host: TransferHost;
  /** Starts the backend Terminal. Called once, when the view mounts. */
  open: OpenTerminal;
  /** Called if `open` rejects; the view stays mounted. */
  onOpenError?: (error: unknown) => void;
  /** The backend Terminal is running. */
  onOpened?(id: TerminalId): void;
  /** The backend Terminal ended; `code` is the shell's exit code, `null` when it was not available. */
  onExit?(code: number | null): void;
  label: string;
  /** Whether it is the focused pane of the shown tab; becoming active refits and focuses the Terminal. */
  active?: boolean;
  /** Whether it is on screen, focused or not; only then does it use graphics acceleration. */
  visible?: boolean;
  /** The Host's own colour scheme, overriding the global one. */
  colorScheme?: string | null;
  /** The byte the Host's Backspace key sends (`Host.terminalBackspace`): what deletes typed text. Absent is DEL. */
  backspace?: TerminalBackspace;
  /** How the Host's Alt (Option) key types (`Host.altKey`); absent follows the `optionAsMeta` setting. */
  altKey?: AltKey;
  /** The Host asks for idle keepalive (`Host.idleKeepaliveSeconds`): said to be off where Shell integration is. */
  idleKeepalive?: boolean;
  historyHostId?: HostId;
  /** The program set a window title (OSC 0/2); an empty string clears it. */
  onTitleChange?(title: string): void;
  /**
   * Set while the shell is live: types `text` into this Terminal alone (never through Broadcast),
   * as one paste. `null` while it is not connected.
   */
  typeRef?: RefObject<((text: string) => Promise<void>) | null>;
  /**
   * Set while the shell is live: uploads dropped `paths` with an In-terminal transfer (`trz` typed at the
   * shell's empty prompt). `null` while it is not connected.
   */
  uploadRef?: RefObject<((paths: string[]) => Promise<InTerminalUpload>) | null>;
  /**
   * The Durable Terminal a pane restored after a restart attaches to again: its saved screen is
   * shown only if it ends where that Terminal's output can go on.
   */
  durable?: DurableTerminalRef;
  /** Whether the pane's screen is saved for after a restart (not for panes that are not restored). */
  savesScreen?: boolean;
  /** It entered or left tmux view, or its tmux windows changed: the workspace shows them as tabs. */
  onTmux?(change: TmuxWorkspaceChange): void;
}

/**
 * An `XtermView` wired to any backend Terminal: input, resize (sent to the
 * backend so vim/tmux reflow) and close on unmount.
 */
export function TerminalSurface({
  paneId,
  host,
  open,
  onOpenError,
  onOpened,
  onExit,
  label,
  active = true,
  visible = active,
  colorScheme,
  backspace,
  altKey,
  idleKeepalive = false,
  historyHostId,
  onTitleChange,
  typeRef,
  uploadRef,
  durable: restoredDurable,
  savesScreen = true,
  onTmux,
}: Props) {
  const { t } = useTranslation();
  const { broadcast, tabId } = useContext(BroadcastPaneContext) ?? {};
  const { activity, tabId: activityTabId } = useContext(TabActivityContext) ?? {};
  const { status, atEmptyPrompt } = useShellIntegration(paneId);
  const unavailable = shellIntegrationUnavailable(status);
  // Read through refs: the Terminal is opened once per mount; later prop changes don't reopen it.
  const openRef = useRef(open);
  const hostRef = useRef(host);
  const backspaceRef = useRef(backspace);
  const imagePasteRef = useRef<(() => Promise<void>) | null>(null);
  const onOpenErrorRef = useRef(onOpenError);
  const onOpenedRef = useRef(onOpened);
  const onExitRef = useRef(onExit);
  const onTitleChangeRef = useRef(onTitleChange);
  const onTmuxRef = useRef(onTmux);
  const labelRef = useRef(label);
  const activeRef = useRef(active);
  const historyHostRef = useRef(historyHostId);
  const restoredDurableRef = useRef(restoredDurable);
  const savesScreenRef = useRef(savesScreen);
  // A pane dragged into another tab keeps its Terminal: Broadcast and tab activity read its tab now.
  const tabIdRef = useRef(tabId);
  const activityTabRef = useRef(activityTabId);
  const suggestionsRef = useRef<ReturnType<typeof attachHistorySuggestions> | null>(null);
  const completionRef = useRef<ReturnType<typeof trackTerminalCompletion> | null>(null);
  const marksRef = useRef<CommandMarks | null>(null);
  const xtermRef = useRef<XTerm | null>(null);
  const rerunRef = useRef<((commandLine: string) => boolean) | null>(null);
  const runAgainRef = useRef<((mark: CommandMark) => "ran" | "asking" | undefined) | null>(null);
  const fillRef = useRef<((text: string) => boolean) | null>(null);
  const { theme } = useTheme();
  const markColors = useMemo(() => commandMarkColors(theme), [theme]);
  const markColorsRef = useRef(markColors);
  const decorationsRef = useRef<CommandDecorations | null>(null);
  const rangeRef = useRef<CommandRange | null>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const [hoveredMark, setHoveredMark] = useState<{ mark: CommandMark; left: number; top: number }>();
  const [markMenu, setMarkMenu] = useState<{ mark: CommandMark; folds: CommandFolds; left: number; top: number; height: number }>();
  // Hiding the tab closes the menu rather than leaving it to reappear.
  const [shownActive, setShownActive] = useState(active);
  if (shownActive !== active) {
    setShownActive(active);
    if (!active) setMarkMenu(undefined);
  }
  const [fix, setFix] = useState<CommandFix>();
  /** A command line Run again waits to type until the user says so (`RerunQuestionDialog`). */
  const [rerunQuestion, setRerunQuestion] = useState<string>();
  const [pathLink, setPathLink] = useState<PathLinkTarget>();
  /** An In-terminal download waiting to be accepted, by request id. */
  const [downloadQuestion, setDownloadQuestion] = useState<number | null>(null);
  /** tmux control mode runs in this Terminal: its screen gets no output and typing does not reach the shell. */
  const [tmuxView, setTmuxView] = useState(false);
  const tmuxDetachRef = useRef<(() => void) | null>(null);
  const [completionView, setCompletionView] = useState<{
    view: CompletionView; textarea: HTMLTextAreaElement | undefined; cursor: CellRect | undefined;
  }>();
  const tRef = useRef(t);

  useEffect(() => {
    tRef.current = t;
    onOpenErrorRef.current = onOpenError;
    onOpenedRef.current = onOpened;
    onExitRef.current = onExit;
    onTitleChangeRef.current = onTitleChange;
    onTmuxRef.current = onTmux;
    labelRef.current = label;
    hostRef.current = host;
    backspaceRef.current = backspace;
    activeRef.current = active;
    historyHostRef.current = historyHostId;
    savesScreenRef.current = savesScreen;
    tabIdRef.current = tabId;
    activityTabRef.current = activityTabId;
    suggestionsRef.current?.refresh();
    completionRef.current?.refresh();
    invalidateAgentReview(paneId);
  });

  useEffect(() => {
    markColorsRef.current = markColors;
    const prefs = getSetting(terminalSetting);
    decorationsRef.current?.update({ colors: markColors, enabled: prefs.commandDecorations });
    rangeRef.current?.update({ colors: markColors, enabled: prefs.commandRange });
  }, [markColors]);

  const attach = useCallback((xterm: XTerm, links: TerminalLinks, browse: TerminalBrowse, paste: (text: string) => void, times?: OutputTimes) => {
    let id: TerminalId | undefined;
    const lifetime = new AbortController();
    const stopNotifications = watchTerminalNotifications(xterm, (body) => {
      notifySystem({ category: "terminal", terminal: lifetime.signal }, (t) => ({
        title: t("notifications.terminal.title"),
        body,
      }), activityTabRef.current);
    });
    const stopProgress = watchTerminalProgress(xterm, (progress) => paneSignals.progress(paneId, progress));
    const triggers = attachTriggers(xterm, {
      triggers: () => getSetting(triggerSetting).rules,
      target: () => {
        const hostId = hostRef.current.id;
        return { hostId, tags: hostsStore.getState().tree.hosts.find((saved) => saved.id === hostId)?.tags };
      },
      onFire: (trigger, line) => {
        if (trigger.action.type === "send") void sendFromTrigger(trigger, trigger.action, line);
        const activityTabId = activityTabRef.current;
        if (trigger.action.type !== "notify" || !activity || activityTabId === undefined) return;
        notifyTrigger(labelRef.current, trigger.name, line, { id: activityTabId, ...activity.notification(activityTabId) });
      },
    });
    // Only this Terminal's own live shell on the normal screen, never a Broadcast or a password prompt.
    const canTriggerSend = () => id !== undefined && connected && !exited && !lifetime.signal.aborted && !browse.active &&
      !movingSourcePane(paneId) && xterm.buffer.active.type === "normal" &&
      !(broadcast && isBroadcastRecipient(broadcast.store.getState(), paneId));
    const sendFromTrigger = async (trigger: Trigger, action: Extract<TriggerAction, { type: "send" }>, line: string) => {
      if (looksLikeSecretPrompt(line) || !canTriggerSend()) return;
      const source = { id, generation };
      const allowed = await triggerSendApprovals.ask(trigger, { key: `host:${hostRef.current.id}`, label: labelRef.current });
      if (!allowed || !canTriggerSend() || id !== source.id || generation !== source.generation) return;
      const data = triggerSendInput(action, { bracketed: isBracketedPaste(xterm), atShellPrompt: shellIntegration.canPasteAtPrompt(paneId) });
      await sendInput(source.id!, data, source.generation).catch(() => undefined);
    };
    let exited = false;
    let connected = true;
    /** Its shell is a Durable Terminal: a dropped Connection comes back to the same shell. */
    let durable = false;
    /** The shell's Shell integration state when its Connection dropped, for the same shell resumed. */
    let keptShell: TrackedShell | undefined;
    /** Output a restarted app replays: shown as a restored screen, without side effects. */
    let replaying: (() => void) | undefined;
    const moved = incomingPane(paneId);
    const resizes = coalesceResizes(resizeTerminal);
    let generation = moved?.generation ?? 0;
    let cwd = moved?.cwd;
    let reportedCwd: string | undefined;
    /** The directory the shell reported last, whatever prompt it belongs to. */
    let latestCwd = moved?.cwd;
    /** The directory of a Durable Terminal shown again after a restart. */
    let restoredCwd: string | undefined;
    let unregisterMove: (() => void) | undefined;
    let unregisterWriter: (() => void) | undefined;
    let localEcho: ReturnType<typeof attachLocalEcho> | undefined;
    /** What xterm sends: it drops the user's own input itself while browse mode is on. */
    const writeInput = (id: TerminalId, data: string, generation?: number) => {
      completion.close();
      suggestions.observeInput(shellIntegration.canPasteAtPrompt(paneId) ? promptInput.observeInput(data) : undefined);
      shellIntegration.input(paneId, data);
      const write = writeTerminal(id, data, generation);
      return e2eHooks ? write.then(() => e2eHooks?.trackInput(xterm, data.length)) : write;
    };
    /** What the app types (Broadcast, Triggers, suggestions, pastes it makes): nothing while browse mode is on. */
    const sendInput = (id: TerminalId, data: string, generation?: number) => {
      if (browse.active) return Promise.resolve();
      localEcho?.appInput();
      return writeInput(id, data, generation);
    };
    const promptInput = trackShellPromptInput(xterm);
    const marks = attachCommandMarks(xterm, {
      integrated: () => ["available", "starting"].includes(shellIntegration.get(paneId).status),
    });
    marksRef.current = marks;
    const stopTimeCommands = times?.followCommands(marks);
    xtermRef.current = xterm;
    const decorations = attachCommandDecorations(xterm, marks, {
      colors: markColorsRef.current,
      enabled: getSetting(terminalSetting).commandDecorations,
      onHover: (mark, element) => {
        const surface = surfaceRef.current;
        if (!mark || !element || !surface) {
          setHoveredMark(undefined);
          return;
        }
        const at = element.getBoundingClientRect();
        const base = surface.getBoundingClientRect();
        setHoveredMark({ mark, left: at.right - base.left + 6, top: at.top - base.top });
      },
      onClick: (mark, element) => {
        const surface = surfaceRef.current;
        if (!surface) return;
        const at = element.getBoundingClientRect();
        const base = surface.getBoundingClientRect();
        setHoveredMark(undefined);
        setMarkMenu({ mark, folds: marks, left: at.right - base.left, top: at.top - base.top, height: at.height });
      },
    });
    decorationsRef.current = decorations;
    const range = attachCommandRange(xterm, marks, {
      colors: markColorsRef.current,
      enabled: getSetting(terminalSetting).commandRange,
    });
    rangeRef.current = range;
    const pathLinks = attachPathLinks(xterm, {
      marks,
      reportedDirectory: () => latestCwd,
      probe: createPathProbe((paths) => probeRemotePaths(hostRef.current.id, paths)),
      activate: (target, alternate) => {
        setPathLink(undefined);
        void openPathInFilePanel(fileBrowsers, { paneId, hostId: hostRef.current.id }, target, alternate, showFilePanel);
      },
      hover: setPathLink,
      links,
      linkOpen: () => getSetting(terminalSetting).linkOpen,
      mac: currentPlatform() === "mac",
    });
    const folds = attachCommandFolds(xterm, marks, {
      label: (rows) => tRef.current("terminal.commandFold.rows", { count: rows }),
      title: tRef.current("terminal.commandFold.unfold"),
    });
    const stickyOptions = () => {
      const prefs = getSetting(terminalSetting);
      return { enabled: prefs.stickyCommand, excluded: prefs.stickyCommandExclude };
    };
    const sticky = attachStickyCommand(xterm, marks, {
      ...stickyOptions(),
      label: tRef.current("terminal.stickyCommand.goTo"),
      onClick: (mark) => {
        decorations.reveal(mark);
        xterm.focus();
      },
    });
    const historyHost = () => {
      const prefs = getSetting(terminalSetting);
      if (id !== undefined && connected && !exited && !lifetime.signal.aborted && activeRef.current &&
        prefs.inlineSuggestions && prefs.commandHistory && prefs.shellIntegration && !movingSourcePane(paneId)) {
        return historyHostRef.current;
      }
    };
    const suggestions = attachHistorySuggestions(xterm, promptInput, {
      host: historyHost,
      atPrompt: () => shellIntegration.canPasteAtPrompt(paneId),
      insert: (suffix) => {
        if (id === undefined || historyHost() === undefined) return false;
        void sendInput(id, terminalPasteInput(suffix, isBracketedPaste(xterm), false), generation).catch(() => undefined);
        return true;
      },
    });
    suggestionsRef.current = suggestions;
    // Types into an empty prompt of this Terminal only (never through Broadcast), with Enter to run it.
    const typeAtPrompt = (text: string, enter: boolean) => {
      if (browse.active) {
        refuseBrowseInput();
        return false;
      }
      if (id === undefined || !connected || exited || lifetime.signal.aborted || movingSourcePane(paneId) ||
        xterm.buffer.active.type !== "normal" || !shellIntegration.get(paneId).atEmptyPrompt) return false;
      const bracketed = xterm.modes.bracketedPasteMode && !xterm.options.ignoreBracketedPasteMode;
      void sendInput(id, terminalPasteInput(text, bracketed, enter), generation).catch(() => undefined);
      return true;
    };
    const rerun = (commandLine: string) => typeAtPrompt(commandLine, true);
    rerunRef.current = rerun;
    // Run again of a Command mark: a command line output may have imitated waits for the user's word.
    const runAgain = (mark: CommandMark) => {
      const { commandLine } = mark;
      if (!commandLine) return;
      if (mark.trusted) return rerun(commandLine) ? "ran" as const : undefined;
      setRerunQuestion(commandLine);
      return "asking" as const;
    };
    runAgainRef.current = runAgain;
    fillRef.current = (text) => typeAtPrompt(text, false);
    // The File panel's paths and `cd`, into this Terminal alone.
    const typeFromApp = (kind: PaneTypingKind, text: string): PaneTyped => {
      const plan = planPaneTyping(kind, {
        live: id !== undefined && connected && !exited && !lifetime.signal.aborted && !movingSourcePane(paneId),
        browse: browse.active,
        tmuxView: tmuxViews.get(paneId) !== undefined,
        alternateScreen: xterm.buffer.active.type !== "normal",
        atEmptyPrompt: shellIntegration.get(paneId).atEmptyPrompt,
      });
      if (plan === "run") return typeAtPrompt(text, true) ? "ran" : "refused";
      if (plan === "browse") return "browse";
      if (plan === "refuse") return "refused";
      paste(text);
      return "typed";
    };
    const unregisterTyping = paneTypings.register(paneId, {
      insert: (text) => typeFromApp("insert", text),
      command: (commandLine) => typeFromApp("command", commandLine),
    });
    // The fix for the newest finished command, looked for once per command; dismissing it keeps it away.
    let fixFor: CommandMark | undefined;
    const checkFix = () => {
      const newest = marks.commands().at(-1);
      const finished = newest?.exitCode !== undefined && getSetting(terminalSetting).commandFixes ? newest : undefined;
      if (finished === fixFor) return;
      fixFor = finished;
      setFix(finished?.commandLine ? commandFix({
        commandLine: finished.commandLine,
        exitCode: finished.exitCode!,
        output: marks.outputText(finished) ?? "",
      }) : undefined);
    };
    const stopFixes = marks.subscribe(checkFix);
    const unregisterOutline = commandOutlines.register(paneId, {
      marks,
      reveal: (mark) => decorations.reveal(mark),
      rerun: (commandLine) => {
        if (!rerun(commandLine)) return false;
        xterm.focus();
        return true;
      },
      rerunCommand: (mark) => {
        const outcome = runAgain(mark);
        if (outcome === "ran") xterm.focus();
        return outcome !== undefined;
      },
    });
    const completion = trackTerminalCompletion(xterm, {
      enabled: () => getSetting(terminalSetting).completionList && activeRef.current && !lifetime.signal.aborted && !browse.active,
      source: () => {
        if (!getSetting(terminalSetting).shellIntegration) return "integrationOff";
        if (id === undefined || !connected || exited || movingSourcePane(paneId) ||
          shellIntegration.get(paneId).status !== "available") return "integrationUnavailable";
        const input = shellIntegration.canPasteAtPrompt(paneId) && promptInput.read();
        return input && input.atEnd ? { id, generation, cwd, input } : "promptUnavailable";
      },
      show: (view) => setCompletionView(view && { view, textarea: xterm.textarea, cursor: cursorCell(xterm) }),
      insert: (source, fragment, text) => {
        const bracketed = xterm.modes.bracketedPasteMode && !xterm.options.ignoreBracketedPasteMode;
        // One Backspace per character typed, then the whole word.
        const erase = eraseInput([...fragment].length, backspaceRef.current);
        void sendInput(source.id, erase + terminalPasteInput(text, bracketed, false), source.generation).catch(() => undefined);
      },
    });
    completionRef.current = completion;
    // Local echo, only while its setting is not off.
    const syncLocalEcho = () => {
      const on = getSetting(terminalSetting).localEcho !== "off";
      if (on && !localEcho) {
        localEcho = attachLocalEcho(xterm, promptInput, {
          mode: () => getSetting(terminalSetting).localEcho,
          latency: echoLatencies.get(paneId).latencyMs,
          eligible: () => id !== undefined && connected && !exited && !lifetime.signal.aborted && !browse.active &&
            !movingSourcePane(paneId) && shellIntegration.canPasteAtPrompt(paneId),
          onSample: (latency) => echoLatencies.sample(paneId, latency),
          onMiss: () => echoLatencies.miss(paneId),
        });
      } else if (!on && localEcho) {
        localEcho.dispose();
        localEcho = undefined;
      }
      localEcho?.update();
    };
    syncLocalEcho();
    const stopSuggestionSettings = watchSetting(terminalSetting, () => {
      syncLocalEcho();
      decorations.update({ colors: markColorsRef.current, enabled: getSetting(terminalSetting).commandDecorations });
      sticky.update(stickyOptions());
      range.update({ colors: markColorsRef.current, enabled: getSetting(terminalSetting).commandRange });
      checkFix();
      suggestions.refresh();
      completion.refresh();
    });
    const resetSuggestions = () => {
      promptInput.reset();
      localEcho?.reset();
      suggestions.reset();
      completion.close();
    };
    const afterOutput = () => {
      promptInput.afterWrite();
      localEcho?.afterWrite();
      if (!lifetime.signal.aborted) {
        suggestions.refresh();
        completion.refresh();
      }
    };
    const enablePaste = (opened: TerminalId) => {
      const sourceGeneration = generation;
      const paste = async () => {
        const path = await saveClipboardImage(opened, { host: hostRef.current, generation: sourceGeneration });
        if (path === null || imagePasteRef.current !== paste || movingSourcePane(paneId)) return;
        const text = quoteDroppedPaths("sh", [path]);
        if (text === null) throw new Error("Cannot quote this path for the remote shell");
        const bracketed = xterm.modes.bracketedPasteMode && !xterm.options.ignoreBracketedPasteMode;
        await sendInput(opened, terminalPasteInput(text, bracketed, false), sourceGeneration);
      };
      imagePasteRef.current = paste;
      if (uploadRef) {
        uploadRef.current = async (paths) => {
          if (browse.active) {
            refuseBrowseInput();
            return "refused";
          }
          if (broadcast && broadcastTypesInto(broadcast.store.getState(), paneId)) return "broadcasting";
          if (movingSourcePane(paneId) || generation !== sourceGeneration || xterm.buffer.active.type !== "normal") {
            return "notAtPrompt";
          }
          const prompt = shellIntegration.takeEmptyPrompt(paneId);
          if (!prompt) return "notAtPrompt";
          await uploadAtPrompt(prompt.terminalId, prompt.promptId, paths);
          return "started";
        };
      }
      if (typeRef) {
        typeRef.current = async (text) => {
          if (movingSourcePane(paneId)) throw new Error("The Terminal is moving to another window");
          if (browse.active) {
            refuseBrowseInput();
            return;
          }
          await sendInput(opened, terminalPasteInput(text, isBracketedPaste(xterm), false), sourceGeneration);
        };
      }
    };
    const disablePaste = () => {
      imagePasteRef.current = null;
      if (typeRef) typeRef.current = null;
      if (uploadRef) uploadRef.current = null;
    };
    /** What the core was last told: whether Broadcast types into this Terminal (no transfer starts then). */
    let toldBroadcasting = false;
    const tellBroadcasting = () => {
      if (id === undefined || !broadcast) return;
      const on = broadcastTypesInto(broadcast.store.getState(), paneId);
      if (on === toldBroadcasting) return;
      toldBroadcasting = on;
      void setTerminalBroadcasting(id, on).catch(() => undefined);
    };
    const stopBroadcastWatch = broadcast?.store.subscribe(tellBroadcasting);
    /** What the core was last told: whether Browse mode is on here (no idle keepalive then). */
    let toldBrowsing = false;
    const tellBrowsing = () => {
      if (id === undefined) return;
      const on = browseModes.isOn(paneId);
      if (on === toldBrowsing) return;
      toldBrowsing = on;
      void setTerminalBrowsing(id, on).catch(() => undefined);
    };
    const stopBrowseWatch = browseModes.subscribe(tellBrowsing);
    /** `newShell`: the Connection came back, so a running Broadcast keeps this Terminal out until it rejoins. */
    const registerWriter = (opened: TerminalId, newShell = false) => {
      const tabId = tabIdRef.current;
      if (broadcast && tabId !== undefined && !unregisterWriter) {
        // Bound to this shell: a write still on its way when the Connection drops never reaches the next one.
        const shell = generation;
        unregisterWriter = registerBroadcastWriter(broadcast, xterm, {
          tabId, paneId, newShell,
          write: (data) => sendInput(opened, data, shell),
          details: { cwd: () => paneSignals.get(paneId)?.cwd, selection: () => xterm.getSelection(), watchOutput: outputWatch.watch },
        });
      }
    };
    const removeWriter = () => {
      unregisterWriter?.();
      unregisterWriter = undefined;
    };
    shellIntegration.open(paneId);
    const stopReview = shellIntegration.store.subscribe(() => invalidateAgentReview(paneId));
    const output = terminalOutputs.track(paneId);
    const acks = trackOutputAcks(moved?.offset);
    const outputWatch = createOutputWatch();
    const screenOutput = mergeOutput((data, messages) => {
      outputWatch.feed(data);
      promptInput.beforeWrite();
      suggestions.hide();
      const bytes = data.byteLength;
      const written = () => {
        acks.written(bytes);
        afterOutput();
      };
      if (e2eHooks) e2eHooks.trackOutput(xterm, data, written, messages);
      else xterm.write(data, written);
    });
    if (moved?.log) output.status("log", { state: "active" });
    if (moved?.recording) output.status("recording", { state: "active" });
    const size = () => ({ cols: xterm.cols, rows: xterm.rows });

    /** Shows the screen a pane restored after a restart had, and says how its Terminal opens after it. */
    async function restoreScreen(): Promise<DurableTerminalAttach | undefined> {
      const saved = await savedScreens.take(paneId);
      lifetime.signal.throwIfAborted();
      if (!saved) return;
      const attachTo = restoredDurableRef.current;
      // A Durable Terminal's output goes on after its screen, or replays it all if the screen does not match.
      // The hook's check value stays with the pane, never in a saved screen.
      const resume = attachTo && saved.durable?.id === attachTo.id
        ? { ...saved.durable, ...(attachTo.check && { check: attachTo.check }) }
        : undefined;
      if (attachTo && !resume) return;
      await restoreSavedScreen(xterm, saved, lifetime.signal, {
        triggers,
        onScreen: () => {
          marks.restore(saved.view.marks);
          if (!resume) marks.interrupt();
        },
        newShell: resume ? undefined : tRef.current("terminal.restoredScreen"),
      });
      if (resume && saved.view.shell) shellIntegration.restore(paneId, saved.view.shell);
      if (resume && saved.view.cwd !== undefined) {
        latestCwd = saved.view.cwd;
        restoredCwd = saved.view.cwd;
      }
      return resume;
    }

    async function openSurface(onEvent: (event: TerminalEvent) => void) {
      if (!moved) {
        const resume = savedScreens.restoring(paneId) ? await restoreScreen() : undefined;
        return openRef.current(size(), onEvent, lifetime.signal, resume);
      }
      await Promise.resolve();
      lifetime.signal.throwIfAborted();
      // The moved screen already ran its Triggers in the other Window.
      triggers.suspend();
      try {
        await restoreTerminalScreen(xterm, moved, lifetime.signal, () => marks.restore(moved.marks, { keepTrust: true }));
      } finally {
        triggers.resume();
      }
      if (moved.shell) {
        const { command } = moved.shell;
        shellIntegration.restore(paneId, {
          ...moved.shell,
          command: command && { ...command, startedAt: command.startedAt - performance.timeOrigin },
        });
      }
      return openRef.current(size(), onEvent, lifetime.signal);
    }

    tmuxDetachRef.current = () => {
      if (browse.active) {
        refuseBrowseInput();
        return;
      }
      if (id !== undefined) void tmuxCommand(id, "detach-client").catch(() => undefined);
    };

    /** Pane output written while the Terminal had no id yet (a replay after a restart), acknowledged once it has. */
    let owedTmuxAcks = 0;
    const acknowledgeTmux = (bytes: number) => {
      if (id === undefined) owedTmuxAcks += bytes;
      else void acknowledgeTerminalOutput(id, bytes).catch(() => undefined);
    };
    /** tmux view started before the Terminal had an id: its windows are listed once it has. */
    let tmuxStartPending = false;
    const enterTmux = () => {
      const view = createTmuxView({
        command: (command) => id === undefined ? Promise.reject(new Error("not open")) : tmuxCommand(id, command),
        act: (action) => id === undefined ? Promise.reject(new Error("not open")) : tmuxAction(id, action),
        acknowledge: acknowledgeTmux,
        history: (pane) => id === undefined ? Promise.reject(new Error("not open")) : tmuxHistory(id, pane),
      }, (change) => onTmuxRef.current?.({ type: "windows", ...change }));
      tmuxViews.open(paneId, view);
      onTmuxRef.current?.({ type: "view", active: true });
      if (id === undefined) tmuxStartPending = true;
      else view.start();
    };
    /** `resumable`: the Connection dropped, so the new shell attaches to the session again. */
    const leaveTmux = (resumable = false) => {
      tmuxStartPending = false;
      if (!tmuxViews.get(paneId)) return;
      tmuxViews.close(paneId);
      onTmuxRef.current?.({ type: "view", active: false, resumable });
    };

    /** The pane closed with End: its Durable Terminal ends instead of detaching. */
    let endedOnClose = false;
    void openSurface((event) => {
      if (lifetime.signal.aborted || exited) return;
      const activityTabId = activityTabRef.current;
      if (event.type === "output") {
        if (activity && activityTabId !== undefined && event.data.length > 0 && !replaying) {
          activity.output(activityTabId);
          if (activity.claimOutputNotice(activityTabId)) notifyNewOutput(labelRef.current, activityTabId);
        }
        screenOutput.push(event.data);
        return;
      }
      if (event.type === "tmuxOutput" || event.type === "tmuxHistory") {
        const view = tmuxViews.get(paneId);
        if (!view) acknowledgeTmux(event.data.byteLength);
        else if (event.type === "tmuxOutput") view.output(event.pane, event.data);
        else view.history(event.pane, event.data);
        return;
      }
      // Whatever follows output acts on the screen once that output is on it.
      screenOutput.flush();
      if (event.type === "outputTime") {
        // Replayed output arrived before the app restarted: its rows get no time.
        if (!replaying) times?.arrived(event.at);
        return;
      }
      if (event.type === "moveFence") {
        invalidateAgentReview(paneId, true);
        resetSuggestions();
        receiveMoveFence(paneId, event.token);
        return;
      }
      if (event.type === "cwd") {
        // The integration reports PWD before each prompt. Keep it paired with
        // that prompt instead of accepting a later standalone OSC 7 report.
        reportedCwd = event.path;
        latestCwd = event.path;
        paneSignals.cwd(paneId, event.path);
        directoryVisits.report(paneId, hostRef.current, event.path);
        return;
      }
      if (event.type === "shellIntegration") {
        if (event.event.type === "promptStart") {
          cwd = reportedCwd;
          reportedCwd = undefined;
        } else if (event.event.type === "commandStart") {
          cwd = undefined;
          reportedCwd = undefined;
        }
        const finished = shellIntegration.event(paneId, event.event, xterm.buffer.active.type === "normal");
        if (event.event.type === "availability") marks.interrupt();
        else if (shellIntegration.get(paneId).status === "available") marks.event(event.event, cwd);
        if (finished && !replaying) {
          notifyCommandFinished(labelRef.current, finished, activity && activityTabId !== undefined
            ? { id: activityTabId, ...activity.notification(activityTabId) }
            : undefined);
        }
        suggestions.refresh();
        completion.refresh();
        return;
      }
      if (event.type === "durable") {
        durable = true;
        return;
      }
      if (event.type === "tmux") {
        const { change } = event;
        if (change.type === "notification") {
          tmuxViews.get(paneId)?.notification(change.notification);
          return;
        }
        if (change.type === "session") {
          onTmuxRef.current?.({ type: "session", session: change.session });
          return;
        }
        if (change.type === "notResumed") {
          // Not counted as output: the offset stays the core's byte count.
          xterm.write(`\r\n\x1b[2m${tRef.current("terminal.tmuxView.notResumed")}\x1b[0m\r\n`);
          onTmuxRef.current?.({ type: "session", session: undefined });
          return;
        }
        setTmuxView(change.type === "entered");
        if (change.type === "entered") enterTmux();
        else leaveTmux(change.reason === "connectionLost");
        return;
      }
      if (event.type === "replaying") {
        if (event.replaying && !replaying) {
          // Its Triggers and notifications ran before the app restarted.
          triggers.suspend();
          times?.arrived(null);
          const loud = quietScreen(xterm);
          replaying = () => {
            loud();
            triggers.resume();
          };
        } else if (!event.replaying && replaying) {
          const done = replaying;
          replaying = undefined;
          // Once xterm has parsed what was replayed.
          xterm.write("", done);
        }
        return;
      }
      if (event.type === "outputGap") {
        // Not counted as output: the offset stays the core's byte count.
        xterm.write(`\r\n\x1b[2m${tRef.current("terminal.outputMissing")}\x1b[0m\r\n`);
        return;
      }
      if (event.type === "loginCommandsStopped") {
        // Not counted as output either. The text is the user's own, from the Host editor.
        const text = [...event.waitFor].map((c) => (/\p{Cc}/u.test(c) ? " " : c)).join("");
        xterm.write(`\r\n\x1b[2m${tRef.current("terminal.loginCommandsStopped", { text })}\x1b[0m\r\n`);
        return;
      }
      if (event.type === "environmentRefused") {
        // Not counted as output. The names are the Host's own (letters, digits and _).
        const start = xterm.buffer.active.cursorX > 0 ? "\r\n" : "";
        xterm.write(`${start}\x1b[2m${tRef.current("connect.details.environmentRefused", { names: event.names.join(", ") })}\x1b[0m\r\n`);
        return;
      }
      if (event.type === "x11Unavailable") {
        // Not counted as output.
        const start = xterm.buffer.active.cursorX > 0 ? "\r\n" : "";
        xterm.write(`${start}\x1b[2m${tRef.current(`connect.details.x11.${event.problem.reason}`, { ...event.problem })}\x1b[0m\r\n`);
        return;
      }
      if (event.type === "connection") {
        const up = isUp(event.state);
        // A Durable Terminal comes back to the same shell, still in its modes, directory and command.
        const sameShell = event.state.state === "resumed";
        const recovered = !connected && event.state.state === "connected";
        if (connected && !up && durable) keptShell = shellIntegration.store.getState().get(paneId);
        connected = up;
        if (!up) directoryVisits.leave(paneId);
        // Not counted as output: the offset stays the core's byte count.
        if (recovered) xterm.write(RECONNECT_RESET);
        if (!durable) {
          cwd = undefined;
          reportedCwd = undefined;
          latestCwd = undefined;
          marks.interrupt();
        }
        resetSuggestions();
        invalidateAgentReview(paneId, true);
        if (connected) {
          generation++;
          if (sameShell && keptShell) shellIntegration.restore(paneId, { ...keptShell, terminalId: id });
          else shellIntegration.open(paneId, id);
          keptShell = undefined;
          if (id !== undefined) {
            enablePaste(id);
            registerWriter(id, true);
          }
        } else {
          disablePaste();
          removeWriter();
          shellIntegration.close(paneId);
        }
        return;
      }
      if (event.type === "terminalLog" || event.type === "recording") {
        output.status(event.type === "terminalLog" ? "log" : "recording", event.status);
        return;
      }
      if (event.type === "agentReview") {
        const request = event.request;
        const requestedGeneration = generation;
        openAgentReview({
          request,
          paneId,
          eligible: () => activeRef.current && connected && !exited && !lifetime.signal.aborted && id === request.terminalId
            && generation === requestedGeneration && !movingSourcePane(paneId)
            && (request.kind === "fileWrite"
              || (!browse.active && xterm.buffer.active.type === "normal" && shellIntegration.isEmptyPrompt(paneId, request.promptId))),
        });
        return;
      }
      if (event.type === "agentReviewClosed") {
        dismissAgentReview(event.id);
        return;
      }
      if (event.type === "inTerminalTransfer") {
        const { requestId, question } = event.question;
        if (question === "acceptDownload") {
          setDownloadQuestion(requestId);
          return;
        }
        const t = tRef.current;
        const picked = question === "downloadDirectory"
          ? pickTerminalOutputDirectory(t("terminal.inTerminalTransfer.downloadTitle")).then((path) => path === null ? null : [path])
          : pickInTerminalUploads(question === "uploadFolders", t(question === "uploadFolders"
            ? "terminal.inTerminalTransfer.uploadFoldersTitle"
            : "terminal.inTerminalTransfer.uploadFilesTitle"));
        void picked
          .catch(() => null)
          .then((paths) => answerTransferQuestion(requestId, paths))
          .catch(() => undefined);
        return;
      }
      if (event.type === "inTerminalTransferWithdrawn") {
        setDownloadQuestion((asked) => asked === event.requestId ? null : asked);
        return;
      }
      if (event.type === "inTerminalTransferRunning") {
        // Out of Broadcast while it runs, typing in or typed into.
        broadcast?.setTransferring(paneId, event.running);
        return;
      }
      if (event.type === "agentScreen") {
        const { requestId, scrollbackLines } = event.request;
        void answerAgentScreen(requestId, readAgentScreen(xterm, scrollbackLines)).catch(() => undefined);
        return;
      }
      if (event.type !== "exit") return;
      exited = true;
      setDownloadQuestion(null);
      setTmuxView(false);
      leaveTmux();
      resetSuggestions();
      marks.interrupt();
      invalidateAgentReview(paneId, true);
      disablePaste();
      removeWriter();
      output.close();
      paneSignals.progress(paneId, null);
      paneSignals.cwd(paneId, undefined);
      directoryVisits.leave(paneId);
      paneSignals.alternateScreen(paneId, false);
      unregisterMove?.();
      if (id !== undefined) void closeTerminal(id).catch(() => undefined);
      id = undefined;
      resizes.detach();
      acks.detach();
      shellIntegration.close(paneId);
      const message =
        event.code === null
          ? tRef.current("terminal.exitedUnknown")
          : tRef.current("terminal.exited", { code: event.code });
      xterm.write(`\r\n\x1b[2m${message}\x1b[0m\r\n`);
      xterm.options.cursorBlink = false;
      onTitleChangeRef.current?.("");
      onExitRef.current?.(event.code);
    }).then(
      (opened) => {
        if (lifetime.signal.aborted || exited) {
          // Closed while opening: a Durable Terminal stays unless the pane closed with End.
          void closeTerminal(opened, !exited && !endedOnClose);
          return;
        }
        id = opened;
        tellBroadcasting();
        tellBrowsing();
        acks.attach(opened);
        if (owedTmuxAcks > 0) acknowledgeTmux(owedTmuxAcks);
        owedTmuxAcks = 0;
        if (tmuxStartPending) {
          tmuxStartPending = false;
          tmuxViews.get(paneId)?.start();
        }
        shellIntegration.attach(paneId, opened);
        suggestions.refresh();
        output.attach(opened);
        if (connected) {
          enablePaste(opened);
          registerWriter(opened);
        }
        unregisterMove = registerMovableTerminal(paneId, opened, xterm, () => {
          const shell = shellIntegration.store.getState().get(paneId);
          return {
            offset: acks.offset(),
            cwd: terminalCwds.lastReported(paneId),
            generation,
            marks: marks.snapshot(),
            shell: shell && {
              ...shell,
              command: shell.command && { ...shell.command, startedAt: performance.timeOrigin + shell.command.startedAt },
            },
          };
        });
        onOpenedRef.current?.(opened);
        savedScreens.done(paneId);
        const shownCwd = moved?.cwd ?? restoredCwd;
        if (shownCwd) {
          terminalCwds.report(paneId, shownCwd);
          paneSignals.cwd(paneId, shownCwd);
        }
        // Catch up on any resize that happened while connecting or reattaching.
        const resize = () => {
          if (lifetime.signal.aborted || id !== opened) return;
          resizes.attach(opened, size());
        };
        if (moved) void movedTerminalReady(paneId)?.then(resize);
        else resize();
      },
      (error: unknown) => {
        if (lifetime.signal.aborted) return;
        shellIntegration.close(paneId);
        onOpenErrorRef.current?.(error);
      },
    );

    const onData = xterm.onData((data) => {
      if (id === undefined) return;
      if (data === "\r") marks.enter();
      // Only the user's own keystrokes, never what the app types (`sendInput`).
      localEcho?.input(data);
      void writeInput(id, data);
    });
    // A command the agent asked to run waits for no browsing Terminal.
    const onBrowse = browse.onChange(() => {
      invalidateAgentReview(paneId);
      localEcho?.reset();
      completion.refresh();
    });
    const onBufferChange = xterm.buffer.onBufferChange((buffer) => {
      localEcho?.reset();
      if (buffer.type === "alternate") shellIntegration.invalidatePrompt(paneId);
      paneSignals.alternateScreen(paneId, buffer.type === "alternate");
    });
    const onResize = xterm.onResize(({ cols, rows }) => {
      localEcho?.reset();
      resizes.request({ cols, rows });
    });
    const stopBell = watchTerminalBell(xterm, () => {
      const activityTabId = activityTabRef.current;
      if (activityTabId !== undefined) activity?.bell(activityTabId);
    });
    const screenSaver = saveScreenWhenIdle(xterm, {
      paneId,
      canSave: () => savesScreenRef.current && id !== undefined && !exited && !replaying && !lifetime.signal.aborted &&
        !movingSourcePane(paneId),
      terminal: () => ({ id, durable }),
      offset: acks.offset,
      marks: () => marks.snapshot(),
      shell: () => shellIntegration.store.getState().get(paneId),
      cwd: () => latestCwd,
    });

    return () => {
      screenSaver.dispose();
      lifetime.abort();
      screenOutput.dispose();
      acks.detach();
      suggestionsRef.current = null;
      completionRef.current = null;
      marksRef.current = null;
      xtermRef.current = null;
      rerunRef.current = null;
      fillRef.current = null;
      stopFixes();
      stopTimeCommands?.();
      setFix(undefined);
      decorationsRef.current = null;
      rangeRef.current = null;
      unregisterOutline();
      unregisterTyping();
      setMarkMenu(undefined);
      sticky.dispose();
      pathLinks.dispose();
      setPathLink(undefined);
      folds.dispose();
      range.dispose();
      decorations.dispose();
      marks.dispose();
      completion.dispose();
      stopSuggestionSettings();
      localEcho?.dispose();
      echoLatencies.remove(paneId);
      suggestions.dispose();
      promptInput.dispose();
      stopReview();
      invalidateAgentReview(paneId, true);
      disablePaste();
      output.close();
      stopNotifications();
      stopProgress();
      triggers.dispose();
      paneSignals.progress(paneId, null);
      paneSignals.cwd(paneId, undefined);
      directoryVisits.leave(paneId);
      paneSignals.alternateScreen(paneId, false);
      removeWriter();
      stopBroadcastWatch?.();
      stopBrowseWatch();
      broadcast?.setTransferring(paneId, false);
      unregisterMove?.();
      onData.dispose();
      onBrowse.dispose();
      onResize.dispose();
      resizes.detach();
      onBufferChange.dispose();
      stopBell();
      shellIntegration.close(paneId);
      tmuxDetachRef.current = null;
      leaveTmux();
      endedOnClose = durableClose.take(paneId);
      if (id !== undefined) void closeTerminal(id, !endedOnClose);
    };
  }, [activity, broadcast, paneId, typeRef, uploadRef]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div ref={surfaceRef} className="relative min-h-0 flex-1">
        <XtermView label={label} active={active} visible={visible} colorScheme={colorScheme} altKey={altKey} onTitleChange={onTitleChange} imagePasteRef={imagePasteRef} attach={attach} outputTimes
          historyHostId={historyHostId} canPasteHistory={() => shellIntegration.canPasteAtPrompt(paneId)}
          atEmptyPrompt={atEmptyPrompt} runAtPrompt={(commandLine) => rerunRef.current?.(commandLine) ?? false}
          onTerminalKey={(event, shortcut) => {
            if (shortcut === "completionList" && completionRef.current?.open(event.repeat)) return true;
            if (completionRef.current?.key(event)) return true;
            if (shortcut && marksRef.current && runCommandMarkShortcut(marksRef.current, shortcut)) return true;
            return suggestionsRef.current?.accept(event) ?? false;
          }}>
          {completionView && active && <TerminalCompletionList {...completionView}
            accept={(candidate) => { completionRef.current?.accept(candidate); }} />}
          {hoveredMark && active && !markMenu && <CommandMarkTooltip {...hoveredMark} />}
          {pathLink && active && <PathLinkTooltip target={pathLink} remote mac={currentPlatform() === "mac"} />}
          {fix && active && atEmptyPrompt && !markMenu && !completionView && <CommandFixPrompt fix={fix}
            onUse={() => {
              if (fix.kind === "link") void openExternalUrl(fix.text).catch(() => undefined);
              else if (!fillRef.current?.(fix.text)) return;
              setFix(undefined);
              xtermRef.current?.focus();
            }}
            onDismiss={() => {
              setFix(undefined);
              xtermRef.current?.focus();
            }} />}
          {markMenu && active && <CommandMarkMenu {...markMenu} canRerun={atEmptyPrompt}
            output={() => marksRef.current?.outputText(markMenu.mark)}
            rerun={(mark) => { runAgainRef.current?.(mark); }}
            onClose={() => {
              setMarkMenu(undefined);
              xtermRef.current?.focus();
            }} />}
        </XtermView>
        <RerunQuestionDialog
          commandLine={rerunQuestion}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            xtermRef.current?.focus();
          }}
          onAnswer={(run) => {
            const commandLine = rerunQuestion;
            setRerunQuestion(undefined);
            if (run && commandLine !== undefined) rerunRef.current?.(commandLine);
          }} />
        <DownloadAcceptDialog
          requestId={downloadQuestion}
          hostName={host.name}
          canRemember={!host.temporary}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            xtermRef.current?.focus();
          }}
          onAnswer={(accept, remember) => {
            if (downloadQuestion === null) return;
            setDownloadQuestion(null);
            void answerDownloadQuestion(downloadQuestion, accept, remember).catch(() => undefined);
          }} />
      </div>
      {tmuxView && (
        <div className="border-border text-muted-foreground flex shrink-0 items-center gap-2 border-t px-3 py-1 text-xs" role="status">
          <span className="min-w-0 flex-1">{t("terminal.tmuxView.active")} {t("terminal.tmuxView.unavailable")}</span>
          <Button type="button" size="xs" variant="outline" onClick={() => tmuxDetachRef.current?.()}>
            {t("terminal.tmuxView.detach")}
          </Button>
        </div>
      )}
      {unavailable && (
        <p className="border-border text-muted-foreground shrink-0 border-t px-3 py-1 text-xs" role="status">
          {t(unavailable)}
          {idleKeepalive && ` ${t("terminal.shellIntegration.idleKeepaliveOff")}`}
        </p>
      )}
    </div>
  );
}
