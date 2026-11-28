import { createContext } from "react";
import { createStore } from "zustand/vanilla";
import { shouldNotifyOutput, type TabAttention, type TabNotify } from "@/features/notifications/notification-policy";
import { createBellSound } from "@/features/terminal/bell-sound";
import { terminalSetting } from "@/features/terminal/terminal-prefs";
import { getSetting, watchSetting } from "@/lib/storage";
import type { TabSeen } from "./tab-status";

const flashDuration = 600;

/** How long a focused tab keeps showing its status before it counts as seen. */
export const statusClearDelay = 2000;

interface TabActivityState {
  unread: ReadonlySet<string>;
  flashing: ReadonlySet<string>;
  /** By tab: commands that ended up to this time (epoch ms) were seen. */
  acknowledged: ReadonlyMap<string, number>;
  /** The focused tab once its status has been shown for `statusClearDelay`. */
  watched: string | null;
}

export function tabSeen(state: TabActivityState, tabId: string): TabSeen {
  return {
    unread: state.unread.has(tabId),
    acknowledgedAt: state.acknowledged.get(tabId) ?? 0,
    watched: state.watched === tabId,
  };
}

/**
 * A window's transient Terminal indicators, keyed by tab so all its splits share them, and what
 * each tab's notifications need: its settings and whether the user is looking at it.
 */
export function createTabActivity({ windowFocused = () => document.hasFocus() }: { windowFocused?: () => boolean } = {}) {
  const store = createStore<TabActivityState>(() => ({
    unread: new Set(),
    flashing: new Set(),
    acknowledged: new Map(),
    watched: null,
  }));
  const flashTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let watchTimer: ReturnType<typeof setTimeout> | undefined;
  const sound = createBellSound();
  let activeId: string | null = null;
  let openTabs = new Set<string>();
  let notifySettings: ReadonlyMap<string, TabNotify> = new Map();
  /** Tabs that told about new output since the user last looked at them. */
  const outputNotified = new Set<string>();
  const attention = (tabId: string): TabAttention => ({ windowFocused: windowFocused(), tabVisible: tabId === activeId });
  const seeActiveTab = () => {
    if (activeId !== null && windowFocused()) outputNotified.delete(activeId);
  };

  /** Marks everything in the tab up to now as seen. */
  function acknowledge(tabId: string, state: Partial<TabActivityState> = {}) {
    const { unread, acknowledged } = store.getState();
    const remaining = new Set(unread);
    remaining.delete(tabId);
    store.setState({ ...state, unread: remaining, acknowledged: new Map(acknowledged).set(tabId, Date.now()) });
  }

  function focus(tabId: string | null) {
    clearTimeout(watchTimer);
    watchTimer = undefined;
    const { watched } = store.getState();
    if (watched !== null && openTabs.has(watched)) acknowledge(watched, { watched: null });
    else if (watched !== null) store.setState({ watched: null });
    if (tabId === null) return;
    watchTimer = setTimeout(() => {
      watchTimer = undefined;
      acknowledge(tabId, { watched: tabId });
    }, statusClearDelay);
  }

  function endFlash(tabId: string) {
    clearTimeout(flashTimers.get(tabId));
    flashTimers.delete(tabId);
    const flashing = new Set(store.getState().flashing);
    flashing.delete(tabId);
    store.setState({ flashing });
  }

  function clearFlashes() {
    if (!flashTimers.size) return;
    for (const timer of flashTimers.values()) clearTimeout(timer);
    flashTimers.clear();
    store.setState({ flashing: new Set() });
  }

  function prepareSound(event: Event) {
    if (event.isTrusted && getSetting(terminalSetting).bell === "sound") sound.prepare();
  }

  return {
    store,
    prepareSound,
    listen() {
      let mode = getSetting(terminalSetting).bell;
      const unwatch = watchSetting(terminalSetting, ({ bell }) => {
        if (bell === mode) return;
        if (mode === "flash") clearFlashes();
        if (mode === "sound") sound.close();
        mode = bell;
        // Settings changes run synchronously inside the gesture that selects the option.
        if (bell === "sound") sound.prepare();
      });
      window.addEventListener("click", prepareSound, true);
      window.addEventListener("focus", seeActiveTab);
      return () => {
        unwatch();
        window.removeEventListener("click", prepareSound, true);
        window.removeEventListener("focus", seeActiveTab);
        clearFlashes();
        clearTimeout(watchTimer);
        watchTimer = undefined;
        sound.close();
      };
    },
    updateWorkspace(nextActiveId: string | null, tabIds: string[], notify: ReadonlyMap<string, TabNotify> = new Map()) {
      const focused = nextActiveId !== activeId;
      activeId = nextActiveId;
      openTabs = new Set(tabIds);
      notifySettings = notify;
      for (const id of outputNotified) {
        if (!openTabs.has(id) || !notify.get(id)?.output) outputNotified.delete(id);
      }
      seeActiveTab();
      if (focused) focus(activeId);
      const { unread, acknowledged } = store.getState();
      const remaining = new Set([...unread].filter((id) => openTabs.has(id)));
      if (remaining.size !== unread.size) store.setState({ unread: remaining });
      if ([...acknowledged.keys()].some((id) => !openTabs.has(id))) {
        store.setState({ acknowledged: new Map([...acknowledged].filter(([id]) => openTabs.has(id))) });
      }
      for (const id of flashTimers.keys()) {
        if (!openTabs.has(id)) endFlash(id);
      }
    },
    /** The tab's notification settings and whether the user is looking at it. */
    notification(tabId: string): { notify: TabNotify; attention: TabAttention } {
      return { notify: notifySettings.get(tabId) ?? {}, attention: attention(tabId) };
    },
    /** Whether output that just arrived in the tab should notify; claiming it waits for the user to look again. */
    claimOutputNotice(tabId: string): boolean {
      if (!openTabs.has(tabId)) return false;
      const send = shouldNotifyOutput({
        tab: notifySettings.get(tabId) ?? {},
        attention: attention(tabId),
        notifiedSinceSeen: outputNotified.has(tabId),
      });
      if (send) outputNotified.add(tabId);
      return send;
    },
    output(tabId: string) {
      if (tabId === activeId || !openTabs.has(tabId)) return;
      const { unread } = store.getState();
      if (!unread.has(tabId)) store.setState({ unread: new Set([...unread, tabId]) });
    },
    bell(tabId: string) {
      if (!openTabs.has(tabId)) return;
      const { bell } = getSetting(terminalSetting);
      if (bell === "sound") {
        sound.play();
      } else if (bell === "flash" && !flashTimers.has(tabId)) {
        flashTimers.set(tabId, setTimeout(() => endFlash(tabId), flashDuration));
        store.setState({ flashing: new Set([...store.getState().flashing, tabId]) });
      }
    },
  };
}

export type TabActivity = ReturnType<typeof createTabActivity>;

export const TabActivityContext = createContext<{ activity: TabActivity; tabId: string } | undefined>(undefined);
