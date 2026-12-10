import { Activity, ArrowDown, ClipboardPaste, Columns2, Copy, Eraser, ExternalLink, FileDown, Highlighter, Link, Plug, RemoveFormatting, Rows2, Search, SquareDashed, TextCursorInput } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ContextMenu, ContextMenuCheckboxItem, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal as XTerm } from "@xterm/xterm";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from "react";
import { exposeTerminal } from "@/lib/e2e";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import { SnippetBar } from "@/features/snippets/SnippetBar";
import { SnippetMenu } from "@/features/snippets/SnippetMenu";
import { useSnippetBar } from "@/features/snippets/use-snippet-bar";
import { useSnippetRunner } from "@/features/snippets/use-snippet-runner";
import { showToast } from "@/features/toasts/toastStore";
import { getSetting } from "@/lib/storage";
import { copyTextWithToast, notifyCopied } from "@/features/toasts/copyFeedback";
import { externalLinkDestination } from "@/lib/external-link";
import { openExternalUrl, readClipboardText, writeClipboardText } from "@/lib/ipc/system";
import { cn } from "@/lib/utils";
import { useTheme } from "@/theme/theme-context";
import { resolveTerminalTheme, terminalSearchDecorations, manualHighlightColors } from "@/theme/terminal-themes";
import type { AltKey, HostId } from "@/lib/ipc/hosts";
import { optionAsMetaFor } from "./host-keys";
import type { TerminalSize } from "@/lib/ipc/terminal";
import { CommandFoldMenuItems } from "./CommandFoldMenuItems";
import { CommandHistoryDialog } from "./CommandHistoryDialog";
import { PasteConfirmDialog } from "./PasteConfirmDialog";
import { TerminalOutputMenuItems } from "./TerminalOutputMenuItems";
import { TimedSendMenuItem, TimedSendProgress } from "./TimedSendControls";
import { startTimedSendRun, timedSendSetting } from "./timed-send-runs";
import { TerminalSearchBar, type SearchDirection, type SearchResults } from "./TerminalSearchBar";
import { BroadcastPaneContext, type Broadcast } from "@/features/workspace/broadcast";
import { BroadcastMenu } from "@/features/workspace/BroadcastGroups";
import { movingSourcePane } from "@/features/workspace/tab-window-move";
import { getResolvedShortcuts } from "@/features/workspace/shortcut-settings";
import { currentPlatform, matchTerminalShortcut, operatingSystem, type TerminalCommand } from "@/features/workspace/shortcuts";
import { linkClick, linkModifier, type HoveredLink, type TerminalLinks } from "./link-click";
import { answerPaste, planPaste, type PasteChoice, type PendingPaste } from "./terminal-input";
import { TerminalPaneMenuContext } from "./terminal-pane-menu";
import { selectAllEvent } from "./terminal-selection";
import { ensureOverviewRuler } from "./command-decorations";
import { zoomTerminalFont, type TerminalPrefs } from "./terminal-prefs";
import { useTerminalPrefs } from "./terminal-prefs-context";
import { invalidSearchQuery, searchQueryFromSelection, type TerminalSearchOption, type TerminalSearchOptions } from "./terminal-search";
import { createScreenResizer } from "./terminal-resize";
import { accumulateZoom, idleZoom, type ZoomInput } from "./terminal-zoom";
import { pingCommand, timestampTexts, unixTimestamp, type UnixTimestamp } from "./terminal-addresses";
import { attachAddressLinks } from "./xterm-address-links";
import { attachClipboardWrites } from "./xterm-clipboard";
import { attachTerminalHighlighting } from "./xterm-highlighting";
import { attachTerminalImages } from "./xterm-images";
import { attachManualHighlights, highlightableSelection } from "./xterm-manual-highlights";
import { attachMouseReporting, type MouseReporting } from "./xterm-mouse";
import { attachPointerHiding } from "./xterm-pointer";
import { attachScrollPin, type ScrollPin, type ScrollPinView } from "./scroll-pin";
import { attachKeyRules } from "./xterm-key-rules";
import { attachScreenSelect } from "./xterm-screen-select";
import { attachBrowseMode, type BrowseMode } from "./xterm-browse-mode";
import { browseModes, refuseBrowseInput } from "./browse-mode";
import { terminalSizes } from "./terminal-sizes";
import { attachWordHighlights } from "./xterm-word-highlights";
import { attachTerminalRenderer } from "./terminal-renderer";
import { usePaletteActions } from "@/features/palette/palette-actions";
import { readCommandError } from "@/lib/ipc/connect";
import { commandOutlines } from "./command-outline";
import { saveScreenAsText } from "./screen-save";
import { screenText } from "./screen-text";
import { attachOutputTimes, type OutputTimeFormat, type OutputTimes } from "./output-times";
import { attachTimeColumn } from "./xterm-time-column";

type BroadcastRecipients = ReturnType<Broadcast["capture"]>;

/** What a backend sees of browse mode: while it is on, input the app types must not reach the shell. */
export type TerminalBrowse = Pick<BrowseMode, "active" | "onChange">;

export const scrollbackLines = 10_000;
/** How long the size overlay stays after the last size change. */
export const SIZE_OVERLAY_MS = 1_000;

interface XtermViewProps {
  label?: string;
  /** Whether it is the focused pane of the shown tab; becoming active refits and focuses the Terminal. */
  active: boolean;
  /** Whether it is on screen (an unfocused split of the shown tab is too); only then does it use WebGL. */
  visible?: boolean;
  /** The Host's own colour scheme, overriding the global one. */
  colorScheme?: string | null;
  /** The Host's own Alt (Option) key choice, overriding the `optionAsMeta` setting (macOS). */
  altKey?: AltKey;
  historyHostId?: HostId;
  canPasteHistory?(): boolean;
  onTerminalKey?(event: KeyboardEvent, shortcut: TerminalCommand | null): boolean;
  /** The shell is at an empty prompt (Shell integration), so the menu may type a command into it. */
  atEmptyPrompt?: boolean;
  /** Types a command line at the empty prompt and runs it, e.g. Ping. Without it the menu offers none. */
  runAtPrompt?(commandLine: string): boolean;
  /** A program set a window title (OSC 0/2); an empty string clears it. */
  onTitleChange?(title: string): void;
  /** The image paste for the running shell, or null between attachments. */
  imagePasteRef?: RefObject<(() => Promise<void>) | null>;
  /**
   * Wires the Terminal to its backend. Called once, after it opens; returns the
   * teardown. Read later-changing values through refs: it is never called again.
   * Link providers it adds report the link under the pointer to `links`, for the menu.
   * While `browse.active`, nothing the backend types for the app (Triggers, Broadcast, dropped paths) may reach the shell.
   * `paste` types text into this Terminal alone as a user paste would (`planPaste`, its confirmation
   * included), never relayed to Broadcast peers. A backend that sets `outputTimes` tells `times` when
   * its output arrived (`times.arrived`, from the Terminal Channel's `outputTime`).
   */
  attach(xterm: XTerm, links: TerminalLinks, browse: TerminalBrowse, paste: (text: string) => void, times?: OutputTimes): () => void;
  /** Its backend reports when output arrived, so the time column (`timeColumn` setting) can show. */
  outputTimes?: boolean;
  /** The backend's overlays, placed over the screen (above the Snippet bar). */
  children?: ReactNode;
  /** The grid size the backend sets (a tmux pane's), instead of what fits the pane. */
  fixedSize?: TerminalSize;
}

function appearanceOptions(
  { fontFamily, fontSize, fontWeight, lineHeight, letterSpacing, cursorStyle, cursorBlink, wordSeparator }: TerminalPrefs,
) {
  return { fontFamily, fontSize, fontWeight, lineHeight, letterSpacing, cursorStyle, cursorBlink, wordSeparator };
}

/**
 * xterm.js with everything a Terminal tab shares, whatever it is attached to:
 * the user's font, size, ligatures and colour scheme (live), find in scrollback,
 * clickable links (opened by a click or Cmd/Ctrl-click, `linkOpen`; the menu opens
 * or copies the one under the pointer), copy on select, the right-click action (`rightClick`; a program
 * reporting the mouse gets the click unless Shift is held, `xterm-mouse.ts`), paste confirmation and
 * programs' clipboard writes (OSC 52, `clipboardWrites`). The menu key and Shift+F10 always open the
 * whole Terminal menu, so its actions stay reachable whatever right-click does.
 */
export function XtermView({
  label, active, visible = active, colorScheme, altKey, historyHostId, canPasteHistory, onTerminalKey, atEmptyPrompt = false, runAtPrompt, onTitleChange, imagePasteRef, attach,
  children, fixedSize, outputTimes = false,
}: XtermViewProps) {
  const { t, i18n } = useTranslation();
  const privacy = usePrivacy();
  const { theme } = useTheme();
  const { broadcast, paneId, tabId } = useContext(BroadcastPaneContext) ?? {};
  const paneMenu = useContext(TerminalPaneMenuContext);
  const { prefs, updatePrefs } = useTerminalPrefs();
  const containerRef = useRef<HTMLDivElement>(null);
  const timeColumnRef = useRef<HTMLDivElement>(null);
  const timeColumnViewRef = useRef<ReturnType<typeof attachTimeColumn> | null>(null);
  /** What the time column shows, for the Terminal opening after the layout effects ran. */
  const timeColumnFormatRef = useRef<OutputTimeFormat | undefined>(undefined);
  const xtermRef = useRef<XTerm | null>(null);
  const applyingPaste = useRef(false);
  const resizerRef = useRef<ReturnType<typeof createScreenResizer> | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const menuFocus = useRef<"terminal" | "search" | "managed">("terminal");
  const searchRef = useRef<SearchAddon | null>(null);
  /** For the find shortcut, which xterm's key handler sees before React renders. */
  const openSearchRef = useRef(() => {});
  /** Find is showing matches; it selects them, which must not mark copies of the word. */
  const findingRef = useRef(false);
  const rendererRef = useRef<ReturnType<typeof attachTerminalRenderer> | null>(null);
  const imagesRef = useRef<ReturnType<typeof attachTerminalImages> | null>(null);
  const manualHighlightsRef = useRef<ReturnType<typeof attachManualHighlights> | null>(null);
  const scrollPinRef = useRef<ScrollPin | null>(null);
  const mouseRef = useRef<MouseReporting | null>(null);
  /** Screen select is showing its labels. */
  const [screenSelecting, setScreenSelecting] = useState(false);
  const browseRef = useRef<BrowseMode | null>(null);
  /** Browse mode is on: the view holds still and nothing typed reaches the shell. */
  const [browsing, setBrowsing] = useState(false);
  /** For browse mode's n / N, which repeat find's query while find is open. */
  const findAgainRef = useRef<(direction: SearchDirection) => void>(() => {});
  /** Whether the view is off the bottom (so the Back to bottom button shows), and output arrived meanwhile. */
  const [scrollView, setScrollView] = useState<ScrollPinView>({ away: false, newOutput: false });
  /** The size overlay's columns and rows while it shows (`sizeOverlay`). */
  const [shownSize, setShownSize] = useState<TerminalSize | null>(null);
  const prefsRef = useRef(prefs);
  const altKeyRef = useRef(altKey);
  const visibleRef = useRef(visible);
  const fixedSizeRef = useRef(fixedSize);
  const palette = resolveTerminalTheme(prefs.colorScheme, colorScheme, theme, prefs.importedSchemes);
  // The scrollbar's overview ruler (Command marks, search matches) draws no edge of its own.
  const xtermTheme = useMemo(() => ({ ...palette, overviewRulerBorder: palette.background }), [palette]);
  const themeRef = useRef(xtermTheme);
  const attachRef = useRef(attach);
  const onTitleChangeRef = useRef(onTitleChange);
  const historyHostRef = useRef(historyHostId);
  const onTerminalKeyRef = useRef(onTerminalKey);
  const [canCopy, setCanCopy] = useState(false);
  /** For the open menu: the selection as text to highlight, and whether any manual highlights are shown. */
  const [highlightText, setHighlightText] = useState<string>();
  const [hasHighlights, setHasHighlights] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResults | null>(null);
  const [pendingPaste, setPendingPaste] = useState<{ preview: PendingPaste; recipients: BroadcastRecipients } | null>(null);
  const [linkDestination, setLinkDestination] = useState<string | null>(null);
  /** The link under the pointer, and the one the open menu acts on. */
  const hoveredLinkRef = useRef<HoveredLink | undefined>(undefined);
  const [menuLink, setMenuLink] = useState<HoveredLink>();
  /** The open menu has every Terminal action, not only those for the link under the pointer. */
  const [fullMenu, setFullMenu] = useState(true);
  /** The selection, when it is exactly one Unix timestamp. */
  const [selectedTime, setSelectedTime] = useState<UnixTimestamp>();
  const keyboardMenu = useRef(false);
  const [historyHost, setHistoryHost] = useState<HostId>();
  if (historyHost !== undefined && (!active || historyHost !== historyHostId)) setHistoryHost(undefined);

  const restoreTerminalFocus = (event: Event) => {
    event.preventDefault();
    if (active) xtermRef.current?.focus();
  };
  const snippetRunner = useSnippetRunner({
    broadcast, paneId, hostId: paneMenu?.hostId, host: paneMenu?.host,
    reportError: (message) => { if (message) showToast(() => message, "error"); },
    onCloseAutoFocus: restoreTerminalFocus,
  });
  const { bar: snippetBar, setShown: showSnippetBar } = useSnippetBar();
  const snippetBarShown = snippetBar.shown && broadcast !== undefined && paneId !== undefined;
  const timeColumn = outputTimes && prefs.timeColumn !== "off" ? prefs.timeColumn : undefined;

  useEffect(() => {
    prefsRef.current = prefs;
    altKeyRef.current = altKey;
    themeRef.current = xtermTheme;
    attachRef.current = attach;
    onTitleChangeRef.current = onTitleChange;
    findingRef.current = searching && query !== "";
    historyHostRef.current = historyHostId;
    visibleRef.current = visible;
    onTerminalKeyRef.current = onTerminalKey;
    fixedSizeRef.current = fixedSize;
  });

  /** Pastes into this xterm in its own bracketed-paste mode, and into each Broadcast peer in that peer's. */
  const applyPaste = useCallback((text: string, recipients: BroadcastRecipients) => {
    const xterm = xtermRef.current;
    if (browseRef.current?.active) {
      refuseBrowseInput();
      return;
    }
    if (!xterm || (paneId !== undefined && movingSourcePane(paneId)) || (recipients && !recipients.canPaste())) return;
    applyingPaste.current = true;
    try {
      xterm.paste(text);
    } finally {
      applyingPaste.current = false;
    }
    recipients?.paste(text);
  }, [paneId]);

  const requestPaste = useCallback((text: string, recipients: BroadcastRecipients) => {
    if (browseRef.current?.active) {
      refuseBrowseInput();
      return;
    }
    if (recipients && !recipients.canPaste()) return;
    const alternateScreen = xtermRef.current?.buffer.active.type === "alternate" && (!recipients || recipients.alternateScreen());
    const plan = planPaste(text, {
      confirm: prefsRef.current.confirmMultilinePaste, alternateScreen, recipients: 1 + (recipients?.peerIds().length ?? 0),
    });
    if (!plan) return;
    if ("ask" in plan) setPendingPaste({ preview: plan.ask, recipients });
    else applyPaste(plan.paste, recipients);
  }, [applyPaste]);

  /** The confirmation's answer: paste the edited text, or send it line by line to the paste's audience. */
  const confirmPaste = (choice: PasteChoice, text: string, recipients: BroadcastRecipients) => {
    const answer = answerPaste(text, choice);
    if (!answer) return;
    if ("paste" in answer) {
      applyPaste(answer.paste, recipients);
      return;
    }
    if (browseRef.current?.active) {
      refuseBrowseInput();
      return;
    }
    if (!broadcast || paneId === undefined || (recipients && !recipients.canPaste())) return;
    const paneIds = [paneId, ...(recipients?.peerIds() ?? [])];
    const { intervalMs } = getSetting(timedSendSetting);
    if (!startTimedSendRun({ broadcast, paneIds, text: answer.sendLines, intervalMs })) {
      showToast((t) => t("terminal.timedSend.unavailable"), "error");
    }
  };

  const captureRecipients = useCallback(() => paneId === undefined ? undefined : broadcast?.capture(paneId), [broadcast, paneId]);
  const pasteImage = useCallback((paste: (() => Promise<void>) | null | undefined) => {
    if (!paste || !prefsRef.current.pasteImages || imagePasteRef?.current !== paste) return;
    if (browseRef.current?.active) {
      refuseBrowseInput();
      return;
    }
    void paste().catch(() => {
      if (imagePasteRef.current === paste) showToast((t) => t("terminal.imagePaste.failed"), "error");
    });
  }, [imagePasteRef]);
  const pasteFromClipboard = useCallback(() => {
    const xterm = xtermRef.current;
    const recipients = captureRecipients();
    const image = prefsRef.current.pasteImages ? imagePasteRef?.current : null;
    void readClipboardText().then((text) => {
      if (xtermRef.current !== xterm) return;
      if (text) requestPaste(text, recipients);
      else pasteImage(image);
    }, () => {
      if (xtermRef.current === xterm) pasteImage(image);
    });
  }, [captureRecipients, imagePasteRef, pasteImage, requestPaste]);

  /** Types the selection as a paste (through `planPaste`), never touching the clipboard. */
  const pasteSelection = useCallback(() => {
    const text = xtermRef.current?.getSelection();
    if (text) requestPaste(text, captureRecipients());
  }, [captureRecipients, requestPaste]);
  /** For the shortcut, which xterm's key handler sees before React renders. */
  const pasteSelectionRef = useRef(pasteSelection);
  useEffect(() => { pasteSelectionRef.current = pasteSelection; });

  const fitIfVisible = useCallback(() => resizerRef.current?.fit(), []);
  // The Snippet bar's rows go before the browser paints, so the screen never sits under it; the
  // app changed the height, not the user, so no size overlay.
  useLayoutEffect(() => {
    resizerRef.current?.fit({ quiet: true });
  }, [snippetBarShown]);
  // The time column takes its width from the screen the same way.
  useLayoutEffect(() => {
    timeColumnFormatRef.current = timeColumn;
    resizerRef.current?.fit({ quiet: true });
    timeColumnViewRef.current?.update({ format: timeColumn });
  }, [timeColumn]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const initial = prefsRef.current;
    const mac = currentPlatform() === "mac";
    const links: TerminalLinks = {
      hover: (link) => { hoveredLinkRef.current = link; },
    };
    const openDestination = (destination: string) => void openExternalUrl(destination).catch(() => undefined);
    const activateLink = (event: MouseEvent, uri: string) => {
      const destination = externalLinkDestination(uri);
      if (!destination || !linkClick(event, prefsRef.current.linkOpen, mac)) return;
      event.preventDefault();
      openDestination(destination);
    };
    const hoverLink = (_event: MouseEvent, uri: string) => {
      const destination = externalLinkDestination(uri);
      setLinkDestination(destination);
      links.hover(destination === null ? undefined : { address: destination, open: () => openDestination(destination) });
    };
    const leaveLink = () => {
      setLinkDestination(null);
      links.hover(undefined);
    };

    const xterm = new XTerm({
      allowProposedApi: true, // Search and keyword highlights use decorations
      ...appearanceOptions(initial),
      linkHandler: {
        // xterm's default permits only HTTP(S). Both callbacks enforce our allowlist.
        allowNonHttpProtocols: true,
        activate: activateLink,
        hover: hoverLink,
        leave: leaveLink,
      },
      scrollback: scrollbackLines,
      theme: themeRef.current,
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    xterm.loadAddon(fit);
    xterm.loadAddon(search);
    xterm.loadAddon(new WebLinksAddon(activateLink, { hover: hoverLink, leave: leaveLink }));
    xterm.open(container);
    xtermRef.current = xterm;
    let sizeTimer: ReturnType<typeof setTimeout> | undefined;
    const showSize = (size: TerminalSize, resized: boolean) => {
      if (paneId !== undefined) terminalSizes.set(paneId, size);
      if (!resized || !prefsRef.current.sizeOverlay) return;
      setShownSize(size);
      clearTimeout(sizeTimer);
      sizeTimer = setTimeout(() => setShownSize(null), SIZE_OVERLAY_MS);
    };
    const resizer = createScreenResizer(xterm, () => {
      // A hidden pane has no size: measure nothing, rather than shrink the shell to a sliver.
      if (container.clientWidth === 0 || container.clientHeight === 0) return;
      if (fixedSizeRef.current) return fixedSizeRef.current;
      const proposed = fit.proposeDimensions();
      return proposed && Number.isFinite(proposed.cols) && Number.isFinite(proposed.rows) ? proposed : undefined;
    }, showSize);
    resizerRef.current = resizer;
    searchRef.current = search;
    const renderer = attachTerminalRenderer(xterm, { ligatures: initial.ligatures, visible: visibleRef.current });
    rendererRef.current = renderer;
    const images = attachTerminalImages(xterm, initial.inlineImages);
    imagesRef.current = images;
    // Before anything else scrolls it, so those scrolls never count as the user's.
    const scrollPin = attachScrollPin(xterm);
    scrollPinRef.current = scrollPin;
    const mouse = attachMouseReporting(xterm, container);
    mouseRef.current = mouse;
    const onScrollView = scrollPin.onChange(() => setScrollView(scrollPin.view()));

    fitIfVisible();

    const platform = currentPlatform();
    const keyRules = attachKeyRules(xterm, operatingSystem(), {
      optionAsMeta: () => optionAsMetaFor(altKeyRef.current, prefsRef.current.optionAsMeta),
      ctrlCCopies: () => prefsRef.current.ctrlCCopies,
    });
    const screenSelect = attachScreenSelect(xterm, {
      patterns: () => ({ kinds: prefsRef.current.screenSelectKinds, pattern: prefsRef.current.screenSelectPattern }),
      choose: (text, paste) => {
        void copyTextWithToast(text).catch(() => undefined);
        if (paste) requestPaste(text, captureRecipients());
      },
    });
    const pointer = attachPointerHiding(container, () => prefsRef.current.hidePointerWhileTyping);
    const onScreenSelect = screenSelect.onChange(() => setScreenSelecting(screenSelect.active));
    const browse = attachBrowseMode(xterm, {
      scrollPin,
      copy: (text) => void copyTextWithToast(text).catch(() => undefined),
      find: () => {
        openSearchRef.current();
        searchInputRef.current?.focus();
      },
      findAgain: (direction) => findAgainRef.current(direction),
    });
    browseRef.current = browse;
    const onBrowse = browse.onChange(() => {
      setBrowsing(browse.active);
      if (paneId !== undefined) browseModes.set(paneId, browse.active ? browse.stop : null);
    });
    xterm.attachCustomKeyEventHandler((event) => {
      // Screen select takes every key while it is on (its read-only textarea keeps input methods out).
      if (event.type !== "keydown") return !screenSelect.active && !browse.active;
      pointer.keydown(event);
      // Input method keys belong to xterm's composition handling, never to a shortcut or feature.
      const rule = keyRules.keydown(event);
      if (rule === "inputMethod") return true;
      if (screenSelect.active) {
        screenSelect.key(event);
        return false;
      }
      // Browse mode takes every key too; nothing reaches the shell while it is on.
      if (browse.active) {
        browse.key(event, matchTerminalShortcut(event, getResolvedShortcuts(platform)));
        return false;
      }
      if (rule === "inputMethodText") return false;
      if (rule === "copySelection") {
        // Cleared, so the next Ctrl+C interrupts again.
        event.preventDefault();
        void copyTextWithToast(xterm.getSelection()).catch(() => undefined);
        xterm.clearSelection();
        return false;
      }
      const shortcut = matchTerminalShortcut(event, getResolvedShortcuts(platform));
      if (onTerminalKeyRef.current?.(event, shortcut)) {
        event.preventDefault();
        return false;
      }
      if (shortcut === "find") {
        event.preventDefault();
        openSearchRef.current();
        searchInputRef.current?.focus();
        return false;
      }
      if (shortcut === "pasteSelection") {
        event.preventDefault();
        pasteSelectionRef.current();
        return false;
      }
      if (shortcut === "screenSelect") {
        event.preventDefault();
        if (!screenSelect.start()) showToast((t) => t("terminal.screenSelect.nothing"));
        return false;
      }
      if (shortcut === "browseMode") {
        event.preventDefault();
        if (!browse.start()) showToast((t) => t("terminal.browse.unavailable"));
        return false;
      }
      if (shortcut === "commandHistory" && historyHostRef.current !== undefined) {
        event.preventDefault();
        setHistoryHost(historyHostRef.current);
        return false;
      }
      // Window shortcuts never get here; a Terminal shortcut on the same chord wins too.
      if (rule && shortcut === null && keyRules.type(event, rule)) {
        event.preventDefault();
        return false;
      }
      const menuKey = !event.altKey && !event.ctrlKey && !event.metaKey &&
        (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey));
      if (!menuKey) return true;
      event.preventDefault();
      keyboardMenu.current = true;
      const { left, top } = container.getBoundingClientRect();
      container.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true, cancelable: true, clientX: left + 8, clientY: top + 8,
      }));
      return false;
    });
    const onResults = search.onDidChangeResults(({ resultIndex, resultCount }) =>
      setResults({ index: resultIndex, count: resultCount }),
    );
    // Selection changes on every mouse move while dragging; copy once it settles.
    let copyTimer: ReturnType<typeof setTimeout> | undefined;
    const onSelection = xterm.onSelectionChange(() => {
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        setSelectedTime(xterm.hasSelection() ? unixTimestamp(xterm.getSelection()) : undefined);
        if (prefsRef.current.copyOnSelect && xterm.hasSelection()) {
          void writeClipboardText(xterm.getSelection()).catch(() => undefined);
        }
      }, 150);
    });
    // xterm fills clipboardData and prevents the default only when it handles a selection.
    const onCopy = (event: ClipboardEvent) => {
      if (event.defaultPrevented && event.clipboardData && xterm.hasSelection()) notifyCopied();
    };
    // WebKit's edit command enables Copy for xterm's selection even when the
    // hidden textarea has no native selection.
    const onBeforeCopy = (event: Event) => {
      if (xterm.hasSelection()) event.preventDefault();
    };
    const onSelectAll = (event: Event) => {
      event.preventDefault();
      xterm.selectAll();
    };
    const onTitle = xterm.onTitleChange((title) => onTitleChangeRef.current?.(title));
    const clipboardWrites = attachClipboardWrites(xterm, {
      mode: () => prefsRef.current.clipboardWrites,
      write: (text) => void writeClipboardText(text).catch(() => undefined),
    });

    // Every paste goes through the planner; capture runs before xterm's own handler.
    const onPaste = (event: ClipboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const clipboard = event.clipboardData;
      const text = clipboard?.getData("text/plain");
      if (text) requestPaste(text, captureRecipients());
      else if (prefsRef.current.pasteImages && clipboard &&
        !clipboard.types.some((type) => type.startsWith("text/"))) {
        // WebKit can omit native image formats from the event. Native code checks the formats before reading the image.
        pasteImage(imagePasteRef?.current);
      }
    };
    // Ctrl/Cmd+wheel and a trackpad pinch: a notch is one step, a pinch's small movements add up (`terminal-zoom.ts`).
    let zoom = idleZoom;
    const zoomBy = (input: ZoomInput) => {
      const result = accumulateZoom(zoom, input, performance.now());
      zoom = result.state;
      // Past a limit, nothing is kept to undo before turning back.
      if (result.steps !== 0 && !zoomTerminalFont(result.steps)) zoom = idleZoom;
    };
    const onZoomWheel = (event: WheelEvent) => {
      if ((!event.ctrlKey && !event.metaKey) || event.altKey || event.shiftKey || event.deltaY === 0) return;
      event.preventDefault();
      event.stopPropagation();
      zoomBy({ kind: "wheel", deltaY: event.deltaY, deltaMode: event.deltaMode });
    };
    // WebKit reports a pinch as gesture events, whose `scale` counts from the gesture's start.
    let gestureScale = 1;
    const scaleOf = (event: Event) => (event as Event & { scale?: number }).scale ?? 1;
    const onGestureStart = (event: Event) => {
      event.preventDefault();
      gestureScale = scaleOf(event);
      zoom = idleZoom;
    };
    const onGestureChange = (event: Event) => {
      event.preventDefault();
      const scale = scaleOf(event);
      if (!(scale > 0) || !(gestureScale > 0)) return;
      zoomBy({ kind: "scale", ratio: scale / gestureScale });
      gestureScale = scale;
    };
    const onGestureEnd = (event: Event) => event.preventDefault();
    container.addEventListener("copy", onCopy);
    if (platform === "mac") {
      container.addEventListener("beforecopy", onBeforeCopy);
      container.addEventListener(selectAllEvent, onSelectAll);
    }
    container.addEventListener("paste", onPaste, true);
    container.addEventListener("wheel", onZoomWheel, { capture: true, passive: false });
    container.addEventListener("gesturestart", onGestureStart);
    container.addEventListener("gesturechange", onGestureChange);
    container.addEventListener("gestureend", onGestureEnd);

    const times = attachOutputTimes(xterm);
    const column = timeColumnRef.current;
    const timeColumnView = column && attachTimeColumn(xterm, times, column, { format: timeColumnFormatRef.current });
    timeColumnViewRef.current = timeColumnView;
    const detach = attachRef.current(xterm, links, browse, (text) => requestPaste(text, undefined), times);
    // After the backend's providers, so a path containing an address stays a path link.
    const addressLinks = attachAddressLinks(xterm, links);
    const wordHighlights = attachWordHighlights(xterm, { suspended: () => findingRef.current });
    const manualHighlights = attachManualHighlights(xterm, manualHighlightColors(themeRef.current));
    manualHighlightsRef.current = manualHighlights;
    const stopBroadcastInput = broadcast && observeBroadcastKeys(container, xterm, captureRecipients, () => applyingPaste.current);
    const unexpose = exposeTerminal(xterm);
    const observer = new ResizeObserver(fitIfVisible);
    observer.observe(container);

    return () => {
      observer.disconnect();
      resizer.dispose();
      clearTimeout(sizeTimer);
      setShownSize(null);
      clearTimeout(copyTimer);
      stopBroadcastInput?.();
      container.removeEventListener("copy", onCopy);
      container.removeEventListener("beforecopy", onBeforeCopy);
      container.removeEventListener(selectAllEvent, onSelectAll);
      container.removeEventListener("paste", onPaste, true);
      container.removeEventListener("wheel", onZoomWheel, true);
      container.removeEventListener("gesturestart", onGestureStart);
      container.removeEventListener("gesturechange", onGestureChange);
      container.removeEventListener("gestureend", onGestureEnd);
      onResults.dispose();
      onScreenSelect.dispose();
      screenSelect.dispose();
      setScreenSelecting(false);
      browse.dispose();
      onBrowse.dispose();
      if (paneId !== undefined) browseModes.set(paneId, null);
      if (paneId !== undefined) terminalSizes.delete(paneId);
      browseRef.current = null;
      setBrowsing(false);
      onScrollView.dispose();
      scrollPin.dispose();
      mouse.dispose();
      mouseRef.current = null;
      keyRules.dispose();
      pointer.dispose();
      scrollPinRef.current = null;
      setScrollView({ away: false, newOutput: false });
      onSelection.dispose();
      onTitle.dispose();
      clipboardWrites.dispose();
      unexpose();
      addressLinks.dispose();
      wordHighlights.dispose();
      manualHighlights.dispose();
      manualHighlightsRef.current = null;
      detach();
      timeColumnView?.dispose();
      timeColumnViewRef.current = null;
      times.dispose();
      renderer.dispose();
      images.disposeTerminal();
      xtermRef.current = null;
      hoveredLinkRef.current = undefined;
      setSelectedTime(undefined);
      resizerRef.current = null;
      searchRef.current = null;
      rendererRef.current = null;
      imagesRef.current = null;
    };
  }, [broadcast, captureRecipients, fitIfVisible, imagePasteRef, paneId, pasteFromClipboard, pasteImage, requestPaste]);

  useEffect(() => {
    const xterm = xtermRef.current;
    if (xterm) xterm.options = { ...appearanceOptions(prefs), theme: xtermTheme };
  }, [prefs, xtermTheme]);

  useEffect(() => {
    manualHighlightsRef.current?.setColors(manualHighlightColors(xtermTheme));
  }, [xtermTheme]);

  useEffect(() => {
    const xterm = xtermRef.current;
    if (active && xterm) return attachTerminalHighlighting(xterm, prefs.highlighting, xtermTheme);
  }, [active, broadcast, paneId, prefs.highlighting, xtermTheme]);

  useEffect(() => {
    imagesRef.current?.setEnabled(prefs.inlineImages);
  }, [prefs.inlineImages]);

  useEffect(() => {
    fitIfVisible();
  }, [fitIfVisible, fixedSize?.cols, fixedSize?.rows]);

  useEffect(() => {
    fitIfVisible();
  }, [fitIfVisible, prefs.fontFamily, prefs.fontSize, prefs.fontWeight, prefs.lineHeight, prefs.letterSpacing]);

  useEffect(() => {
    rendererRef.current?.setLigatures(prefs.ligatures);
  }, [prefs.ligatures]);

  useEffect(() => {
    rendererRef.current?.setVisible(visible);
  }, [visible]);

  useEffect(() => {
    if (!active) return;
    fitIfVisible();
    if (!searching) xtermRef.current?.focus();
  }, [active, fitIfVisible, searching]);

  const find = useCallback((
    query: string, direction: SearchDirection, incremental = false, options: TerminalSearchOptions = prefsRef.current,
  ) => {
    const search = searchRef.current;
    const xterm = xtermRef.current;
    if (!search || !xterm) return;
    if (!query || invalidSearchQuery(query, options)) {
      search.clearDecorations();
      setResults(null);
      return;
    }
    // Matches show as ticks in the scrollbar's overview ruler, beside the Command marks.
    ensureOverviewRuler(xterm);
    const searchOptions = {
      caseSensitive: options.searchCaseSensitive,
      wholeWord: options.searchWholeWord,
      regex: options.searchRegex,
      decorations: terminalSearchDecorations,
      incremental,
    };
    if (direction === "next") search.findNext(query, searchOptions);
    else search.findPrevious(query, searchOptions);
  }, []);

  /** Opens find, filled with the selection when it is a short single line. Once open, the selection is find's own match. */
  const openSearch = useCallback(() => {
    const xterm = xtermRef.current;
    const selected = !searching && xterm?.hasSelection()
      ? searchQueryFromSelection(xterm.getSelection(), prefsRef.current)
      : undefined;
    setSearching(true);
    if (selected === undefined) return;
    setQuery(selected);
    // Incremental starts at the selection, so the selected text becomes the current match.
    find(selected, "next", true);
  }, [find, searching]);
  useEffect(() => { openSearchRef.current = openSearch; });

  /** Saves the whole Terminal, screen history and folded output included, as a text file. */
  const saveScreen = useCallback(() => {
    const xterm = xtermRef.current;
    if (!xterm) return;
    const marks = paneId === undefined ? undefined : commandOutlines.get(paneId)?.marks;
    void saveScreenAsText(xterm, {
      title: t("terminal.saveScreen.title"),
      name: label ?? "terminal",
      read: () => marks ? marks.screenText() : screenText(xterm),
    }).then(
      (path) => path !== null && showToast((t) => t("terminal.saveScreen.saved", { path })),
      (error: unknown) => showToast((t) => t("terminal.saveScreen.failed", { message: readCommandError(error).message }), "error"),
    );
  }, [label, paneId, t]);
  usePaletteActions(useMemo(() => active
    ? [{ id: "terminal.saveScreen", title: t("terminal.saveScreen.action"), run: saveScreen }]
    : [], [active, saveScreen, t]));
  useEffect(() => {
    findAgainRef.current = (direction) => {
      if (!searching || !query) return;
      find(query, direction);
      browseRef.current?.toSelection();
    };
  });

  const toggleSearchOption = useCallback((option: TerminalSearchOption) => {
    const next = { ...prefsRef.current, [option]: !prefsRef.current[option] };
    updatePrefs({ [option]: next[option] });
    // The addon redraws its matches only for a new term.
    searchRef.current?.clearDecorations();
    find(query, "next", true, next);
  }, [find, query, updatePrefs]);

  const closeSearch = useCallback(() => {
    // Browse mode carries on from the match find chose.
    browseRef.current?.toSelection();
    searchRef.current?.clearDecorations();
    setResults(null);
    setQuery("");
    setSearching(false);
    xtermRef.current?.focus();
  }, []);

  /** A right-click opens the menu (`fullMenu` or a link's) unless this prevents it. */
  const onTerminalContextMenu = (event: ReactMouseEvent) => {
    if (keyboardMenu.current) return;
    // The program reporting the mouse had the right-click already.
    if (mouseRef.current?.reportsTo(event.nativeEvent)) {
      event.preventDefault();
      return;
    }
    // Right-clicking a link opens its menu whatever right-click does elsewhere.
    const action = prefsRef.current.rightClick;
    if (action === "menu" || hoveredLinkRef.current) return;
    event.preventDefault();
    const xterm = xtermRef.current;
    if (action === "copyOrPaste" && xterm?.hasSelection()) {
      void copyTextWithToast(xterm.getSelection()).catch(() => undefined);
      xterm.clearSelection();
    } else if (action !== "none") {
      pasteFromClipboard();
    }
  };

  return (
    <div className="flex h-full w-full flex-col">
      <div className="relative min-h-0 w-full flex-1">
        <ContextMenu onOpenChange={(open) => {
          if (open) {
            menuFocus.current = "terminal";
            setFullMenu(keyboardMenu.current || prefsRef.current.rightClick === "menu");
            setMenuLink(keyboardMenu.current ? undefined : hoveredLinkRef.current);
            keyboardMenu.current = false;
            const xterm = xtermRef.current;
            setCanCopy(xterm?.hasSelection() ?? false);
            setHighlightText(xterm?.hasSelection() ? highlightableSelection(xterm.getSelection()) : undefined);
            setHasHighlights((manualHighlightsRef.current?.list().length ?? 0) > 0);
            xtermRef.current?.focus();
          }
        }}>
          <div className="flex h-full w-full">
            {/* When each row's output arrived; its rows sit level with the screen's (`xterm-time-column.ts`). */}
            <div
              ref={timeColumnRef}
              hidden={!timeColumn}
              aria-hidden="true"
              className="terminal-time-column relative h-full shrink-0 overflow-hidden"
              style={{
                fontFamily: prefs.fontFamily,
                fontSize: prefs.fontSize,
                "--terminal-time-color": palette.foreground,
              } as CSSProperties}
            />
            <ContextMenuTrigger asChild onContextMenu={onTerminalContextMenu}>
              <div
                ref={containerRef}
                className={cn("h-full min-w-0 flex-1 py-2 pr-1 pl-3", !prefs.inlineImages && "[&_.xterm-image-layer]:hidden")}
                aria-label={label}
              />
            </ContextMenuTrigger>
          </div>
          {(fullMenu || menuLink) && (
            <ContextMenuContent aria-label={t("terminal.menu.label")} onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (!active || pendingPaste) return;
              if (menuFocus.current === "search") searchInputRef.current?.focus();
              if (menuFocus.current === "terminal") xtermRef.current?.focus();
            }}>
              {menuLink?.kind === "ip" && (
                <>
                  {runAtPrompt && (
                    <ContextMenuItem disabled={!atEmptyPrompt || !menuLink.connectable || browsing}
                      onSelect={() => runAtPrompt(pingCommand(menuLink.address))}>
                      <Activity />{t("terminal.address.ping", { address: privacy.address(menuLink.address) })}
                    </ContextMenuItem>
                  )}
                  {paneMenu?.quickConnect && (
                    <ContextMenuItem disabled={!menuLink.connectable} onSelect={() => {
                      menuFocus.current = "managed";
                      paneMenu.quickConnect?.({ address: menuLink.address, port: 22 });
                    }}>
                      <Plug />{t("quickConnect.connectTo", { target: privacy.target({ address: menuLink.address, port: 22 }) })}
                    </ContextMenuItem>
                  )}
                  <ContextMenuItem onSelect={() => void copyTextWithToast(menuLink.address).catch(() => undefined)}>
                    <Copy />{t("terminal.address.copy")}
                  </ContextMenuItem>
                </>
              )}
              {menuLink && menuLink.kind !== "ip" && (
                <>
                  <ContextMenuItem onSelect={menuLink.open}>
                    <ExternalLink />{t("terminal.link.openLink")}
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={() => void copyTextWithToast(menuLink.address).catch(() => undefined)}>
                    <Link />{t("terminal.link.copyAddress")}
                  </ContextMenuItem>
                </>
              )}
              {menuLink && fullMenu && <ContextMenuSeparator />}
              {fullMenu && (
                <>
                  <ContextMenuItem disabled={!canCopy} onSelect={() => {
                    const text = xtermRef.current?.getSelection();
                    if (text) void copyTextWithToast(text).catch(() => undefined);
                  }}>
                    <Copy />{t("macosMenu.copy")}
                  </ContextMenuItem>
                  <ContextMenuItem disabled={browsing} onSelect={pasteFromClipboard}>
                    <ClipboardPaste />{t("macosMenu.paste")}
                  </ContextMenuItem>
                  <ContextMenuItem disabled={!canCopy || browsing} onSelect={pasteSelection}>
                    <TextCursorInput />{t("terminal.menu.pasteSelection")}
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={() => xtermRef.current?.selectAll()}>
                    <SquareDashed />{t("macosMenu.selectAll")}
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem onSelect={() => {
                    menuFocus.current = "search";
                    openSearch();
                  }}>
                    <Search />{t("terminal.search.placeholder")}
                  </ContextMenuItem>
                  <ContextMenuItem disabled={highlightText === undefined} onSelect={() => {
                    if (highlightText !== undefined) manualHighlightsRef.current?.add(highlightText);
                  }}>
                    <Highlighter />{t("terminal.highlights.add")}
                  </ContextMenuItem>
                  <ContextMenuItem disabled={!hasHighlights} onSelect={() => manualHighlightsRef.current?.clear()}>
                    <RemoveFormatting />{t("terminal.highlights.clear")}
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={() => xtermRef.current?.clear()}>
                    <Eraser />{t("terminal.menu.clear")}
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={() => {
                    menuFocus.current = "managed";
                    saveScreen();
                  }}>
                    <FileDown />{t("terminal.saveScreen.action")}
                  </ContextMenuItem>
                  {paneId !== undefined && <CommandFoldMenuItems paneId={paneId} />}
                  {paneMenu && (
                    <>
                      <ContextMenuSeparator />
                      <ContextMenuItem disabled={!paneMenu.split} onSelect={() => {
                        menuFocus.current = "managed";
                        paneMenu.split?.("horizontal");
                      }}>
                        <Columns2 />{t("tabs.splitRight")}
                      </ContextMenuItem>
                      <ContextMenuItem disabled={!paneMenu.split} onSelect={() => {
                        menuFocus.current = "managed";
                        paneMenu.split?.("vertical");
                      }}>
                        <Rows2 />{t("tabs.splitDown")}
                      </ContextMenuItem>
                    </>
                  )}
                  {paneId !== undefined && (
                    <>
                      <ContextMenuSeparator />
                      {broadcast && <SnippetMenu broadcast={broadcast} paneId={paneId} hostId={paneMenu?.hostId} onRun={(snippet) => {
                        if (snippetRunner.run(snippet)) menuFocus.current = "managed";
                      }} />}
                      {broadcast && (
                        <ContextMenuCheckboxItem checked={snippetBar.shown} onCheckedChange={showSnippetBar}>
                          {t("snippets.bar.label")}
                        </ContextMenuCheckboxItem>
                      )}
                      {broadcast && <TimedSendMenuItem broadcast={broadcast} paneId={paneId} browsing={browsing}
                        selection={() => xtermRef.current?.getSelection() ?? ""}
                        onOpen={() => { menuFocus.current = "managed"; }} />}
                      {broadcast && tabId !== undefined && <BroadcastMenu broadcast={broadcast} paneId={paneId} tabId={tabId} />}
                      <TerminalOutputMenuItems paneId={paneId} />
                    </>
                  )}
                </>
              )}
            </ContextMenuContent>
          )}
        </ContextMenu>
        {shownSize && (
          <div
            role="status"
            data-terminal-size
            aria-label={t("terminal.size.label", { cols: shownSize.cols, rows: shownSize.rows })}
            className="pointer-events-none absolute top-1/2 left-1/2 z-10 -translate-x-1/2 -translate-y-1/2 rounded-md border border-border bg-popover px-3 py-1.5 text-sm text-popover-foreground tabular-nums shadow-overlay"
          >
            {t("terminal.size.overlay", { cols: shownSize.cols, rows: shownSize.rows })}
          </div>
        )}
        {linkDestination && (
          <div
            role="tooltip"
            dir="ltr"
            className="pointer-events-none absolute inset-x-3 bottom-2 z-10 w-fit max-w-full wrap-anywhere rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-overlay"
          >
            {linkDestination}
            {prefs.linkOpen === "modifierClick" && (
              <span className="text-muted-foreground">
                {" · "}{t("terminal.link.open", {
                  click: t("terminal.link.modifierClick", { modifier: linkModifier(currentPlatform() === "mac") }),
                })}
              </span>
            )}
          </div>
        )}
        {selectedTime && (
          <div
            role="status"
            aria-label={t("terminal.timestamp.label")}
            className="pointer-events-none absolute right-3 bottom-2 z-10 w-fit max-w-[calc(100%-1.5rem)] rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-overlay"
          >
            <span className="text-muted-foreground">{t("terminal.timestamp.label")} · </span>
            {t("terminal.timestamp.value", timestampTexts(selectedTime, i18n.language))}
          </div>
        )}
        {screenSelecting && (
          <div
            role="status"
            className="pointer-events-none absolute bottom-3 left-1/2 z-10 w-fit max-w-[calc(100%-1.5rem)] -translate-x-1/2 rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-overlay"
          >
            {t("terminal.screenSelect.hint")}
          </div>
        )}
        {browsing && !screenSelecting && (
          <div
            role="status"
            className="pointer-events-none absolute bottom-3 left-1/2 z-10 w-fit max-w-[calc(100%-1.5rem)] -translate-x-1/2 rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-overlay"
          >
            {t("terminal.browse.hint")}
          </div>
        )}
        {scrollView.away && !screenSelecting && !browsing && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="outline"
                size="xs"
                aria-label={t(scrollView.newOutput ? "terminal.scrollToBottom.newOutputLabel" : "terminal.scrollToBottom.label")}
                className="bg-popover text-popover-foreground shadow-overlay absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full"
                // Keep focus in the Terminal.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  scrollPinRef.current?.toBottom();
                  xtermRef.current?.focus();
                }}
              >
                <ArrowDown />
                {scrollView.newOutput && t("terminal.scrollToBottom.newOutput")}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={4}>{t("terminal.scrollToBottom.label")}</TooltipContent>
          </Tooltip>
        )}
        <TimedSendProgress paneId={paneId} onAnswered={() => { if (active) xtermRef.current?.focus(); }} />
        {searching && (
          <TerminalSearchBar inputRef={searchInputRef} query={query} onQueryChange={setQuery} options={prefs}
            onToggleOption={toggleSearchOption} results={results} onFind={find} onClose={closeSearch} />
        )}
        {snippetRunner.dialog}
        <CommandHistoryDialog
          hostId={active && historyHost === historyHostId ? historyHost : undefined}
          onClose={() => setHistoryHost(undefined)}
          onCloseAutoFocus={restoreTerminalFocus}
          onPaste={(command) => {
            const xterm = xtermRef.current;
            if (!xterm || xterm.buffer.active.type !== "normal" || !canPasteHistory?.()) return "promptUnavailable";
            // Only a bracketed paste can carry CR, LF or Tab without acting as a key.
            // Reject other control characters, including an embedded end-paste sequence.
            const bracketed = xterm.modes.bracketedPasteMode && !xterm.options.ignoreBracketedPasteMode;
            if (/(?![\t\r\n])\p{Cc}/u.test(command) || (!bracketed && /[\t\r\n]/.test(command))) return "unsafePaste";
            applyPaste(command, undefined);
            setHistoryHost(undefined);
          }}
        />
        <PasteConfirmDialog
          paste={pendingPaste?.preview ?? null}
          onCloseAutoFocus={restoreTerminalFocus}
          lineByLine={!!broadcast && paneId !== undefined}
          onConfirm={({ choice, text }) => {
            if (pendingPaste) confirmPaste(choice, text, pendingPaste.recipients);
            setPendingPaste(null);
          }}
          onCancel={() => setPendingPaste(null)}
        />
        {children}
      </div>
      {snippetBarShown && (
        <SnippetBar broadcast={broadcast} paneId={paneId} hostId={paneMenu?.hostId} onRun={(snippet) => {
          if (!snippetRunner.run(snippet)) xtermRef.current?.focus();
        }} />
      )}
    </div>
  );
}

/** xterm also emits onData for shell queries and focus reports. Relay only keyboard input. */
function observeBroadcastKeys(
  container: HTMLElement, xterm: XTerm, capture: () => BroadcastRecipients, pasting: () => boolean,
) {
  const textarea = xterm.textarea;
  if (!textarea) return;
  let keyEvent: Event | undefined;
  let composition: BroadcastRecipients;
  let compositionTimer: ReturnType<typeof setTimeout> | undefined;
  const keyboardEvents = ["keydown", "keypress", "input"];
  const onKeyboardEvent = (event: Event) => {
    if (event.target === textarea && textarea.ownerDocument.activeElement === textarea) keyEvent = event;
  };
  const expectComposition = () => {
    if (textarea.ownerDocument.activeElement !== textarea) return;
    const recipients = capture();
    if (!recipients) return;
    composition = recipients;
    clearTimeout(compositionTimer);
    // xterm finalizes IME text in a zero-delay timer scheduled by its earlier textarea listener.
    compositionTimer = setTimeout(() => { composition = undefined; }, 0);
  };
  const onImeKey = (event: KeyboardEvent) => {
    if (event.keyCode === 229) expectComposition();
  };
  const onData = xterm.onData((data) => {
    if (pasting() || textarea.ownerDocument.activeElement !== textarea || !data) return;
    if (keyEvent && keyEvent.eventPhase !== Event.NONE) {
      capture()?.send(data);
    } else if (composition && (data === "\x7f" || (!/[\p{Cc}]/u.test(data) && textarea.value.endsWith(data)))) {
      // A parser-generated protocol reply can arrive while the IME timer is pending.
      composition.send(data);
      composition = undefined;
    }
  });
  for (const event of keyboardEvents) container.addEventListener(event, onKeyboardEvent, true);
  textarea.addEventListener("compositionend", expectComposition);
  textarea.addEventListener("keydown", onImeKey, true);
  return () => {
    clearTimeout(compositionTimer);
    for (const event of keyboardEvents) container.removeEventListener(event, onKeyboardEvent, true);
    textarea.removeEventListener("compositionend", expectComposition);
    textarea.removeEventListener("keydown", onImeKey, true);
    onData.dispose();
  };
}
