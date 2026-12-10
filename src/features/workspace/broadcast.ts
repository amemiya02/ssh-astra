import { createContext } from "react";
import { createStore } from "zustand/vanilla";
import { looksLikePasswordPrompt } from "@/features/terminal/secret-prompts";
import { terminalPasteInput } from "@/features/terminal/terminal-input";

/** The two preset groups: the focused Terminal's tab, and the whole Window. */
export type BroadcastScope = "tab" | "window";
/** A named set of a Window's Terminals that Broadcast can be limited to. A Terminal is in at most one. */
export interface BroadcastGroup {
  id: string;
  name: string;
  paneIds: readonly string[];
}
type Mode = { scope: BroadcastScope; tabId: string } | { scope: "group"; groupId: string };
/** What a Snippet reads from the Terminal it types into. */
export interface WriterDetails {
  /** The shell program (a name or path), when the app knows it: a Local terminal's. */
  shell?: string;
  /** The shell's last reported directory. */
  cwd?(): string | undefined;
  /** The Terminal's selected text. */
  selection?(): string;
  /** Hears this shell's output from now on (text with escape sequences), for a Snippet step that waits for it. */
  watchOutput?(listener: (text: string) => void): () => void;
}

/** The text before a Terminal's cursor on the normal screen, with the buffer row it ends on. */
export interface CursorLine {
  row: number;
  text: string;
}

export interface WriterOptions {
  /** Reads the cursor's line, checked for a password prompt after each output (`screenChanged`). */
  cursorLine?(): CursorLine | undefined;
  /** The pane's shell replaced one that went away (a reconnect): while Broadcast is on, it stays out until rejoined. */
  newShell?: boolean;
}

/** One shell's input; its `write` identifies the shell (`followTabs` copies the entry, keeping it). */
type Writer = {
  tabId: string;
  write(data: string): void | Promise<void>;
  bracketedPaste(): boolean;
  /** The shell's Terminal shows the alternate screen (a full-screen program). */
  alternateScreen(): boolean;
  details: WriterDetails;
  cursorLine?(): CursorLine | undefined;
};

interface State {
  mode: Mode | null;
  writers: ReadonlyMap<string, Writer>;
  /**
   * Input reaches the focused Terminal only until `resume()`: a recipient's screen asks for a
   * password (`paneId`), or the user paused Broadcast (`byUser`).
   */
  paused: { paneId: string } | { byUser: true } | null;
  /** Panes whose shell was replaced while Broadcast was on: out of it until `rejoin(paneId)` or a new Broadcast. */
  left: ReadonlySet<string>;
  /** Panes running an In-terminal transfer: out of every Broadcast, neither typing into nor typed into, until it ends. */
  transferring: ReadonlySet<string>;
  /** This Window's named groups, saved with its layout. */
  groups: readonly BroadcastGroup[];
}

/** The named group the pane belongs to. */
export function broadcastGroupOf({ groups }: Pick<State, "groups">, paneId: string): BroadcastGroup | undefined {
  return groups.find((group) => group.paneIds.includes(paneId));
}

/** The pane's shell is in the running Broadcast's group (whether or not it left it). */
function inBroadcastGroup(state: State, paneId: string): boolean {
  const { mode, writers } = state;
  const writer = writers.get(paneId);
  if (!writer || !mode) return false;
  if (mode.scope === "group") return broadcastGroupOf(state, paneId)?.id === mode.groupId;
  return mode.scope === "window" || mode.tabId === writer.tabId;
}

export function isBroadcastRecipient(state: State, paneId: string): boolean {
  return !state.left.has(paneId) && !state.transferring.has(paneId) && inBroadcastGroup(state, paneId);
}

/**
 * The running Broadcast types into this pane's shell (paused or not, and even while its own In-terminal transfer
 * keeps it out): the core turns down any transfer program started there.
 */
export function broadcastTypesInto(state: State, paneId: string): boolean {
  return !state.left.has(paneId) && inBroadcastGroup(state, paneId);
}

/** The pane is out of the running Broadcast because its shell was replaced (`rejoin` brings it back). */
export function leftBroadcast(state: State, paneId: string): boolean {
  return state.left.has(paneId) && inBroadcastGroup(state, paneId);
}

/** One in-memory Broadcast per window, starting with the window's saved `groups`. A registration belongs to one live shell. */
export function createBroadcast(groups: readonly BroadcastGroup[] = []) {
  const store = createStore<State>(() => ({
    mode: null, writers: new Map(), paused: null, left: new Set(), transferring: new Set(), groups,
  }));
  let activePaneId: string | undefined;
  let openPanes: ReadonlySet<string> = new Set();
  /** The prompt each pane showed when the user resumed: it does not pause Broadcast again. */
  const resumedOver = new Map<string, string>();

  const stop = () => store.setState({ mode: null, paused: null, left: new Set() });
  /** A new Broadcast: every Terminal joins, and any one already asking for a password pauses it. */
  function start(mode: Mode) {
    resumedOver.clear();
    store.setState({ mode, paused: null, left: new Set() });
    checkPrompts(recipients().map(([id]) => id));
  }
  const promptOn = (writer: Writer): string | undefined => {
    const line = writer.cursorLine?.();
    return line && looksLikePasswordPrompt(line.text) ? `${line.row}\n${line.text}` : undefined;
  };
  const recipients = () => {
    const state = store.getState();
    return [...state.writers].filter(([id]) => openPanes.has(id) && isBroadcastRecipient(state, id));
  };
  /** Pauses Broadcast for the first recipient (of `paneIds`) whose screen asks for a password it was not resumed over. */
  function checkPrompts(paneIds: readonly string[]) {
    const state = store.getState();
    if (!state.mode || state.paused) return;
    for (const paneId of paneIds) {
      const writer = state.writers.get(paneId);
      if (!writer || !openPanes.has(paneId) || !isBroadcastRecipient(state, paneId)) continue;
      const prompt = promptOn(writer);
      if (prompt === undefined) resumedOver.delete(paneId);
      else if (resumedOver.get(paneId) !== prompt) {
        store.setState({ paused: { paneId } });
        return;
      }
    }
  }

  function captureRoute(paneId: string) {
    const state = store.getState();
    const { mode, writers } = state;
    const source = writers.get(paneId);
    if (activePaneId !== paneId || !source || !openPanes.has(paneId)) return;
    const broadcasts = isBroadcastRecipient(state, paneId) && !state.paused;
    const peers = broadcasts
      ? [...writers].filter(([id]) => id !== paneId && openPanes.has(id) && isBroadcastRecipient(state, id))
      : [];
    return {
      source,
      broadcasts,
      stillFocused: () => activePaneId === paneId && store.getState().writers.get(paneId)?.write === source.write,
      /** The captured peers that are still open with the same shell, by pane id. */
      livePeerEntries() {
        const current = store.getState();
        if (current.mode !== mode || current.paused) return [];
        return peers.filter(([id, writer]) =>
          openPanes.has(id) && current.writers.get(id)?.write === writer.write && isBroadcastRecipient(current, id));
      },
      livePeers() {
        return this.livePeerEntries().map(([, writer]) => writer);
      },
    };
  }

  /** Saves `groups` without empty ones; a Broadcast to a group that is gone stops. */
  function setGroups(next: readonly BroadcastGroup[]) {
    const groups = next.filter((group) => group.paneIds.length > 0);
    const { mode } = store.getState();
    store.setState({ groups });
    if (mode?.scope === "group" && !groups.some((group) => group.id === mode.groupId)) stop();
  }
  /** `paneId` leaves its named group, then joins `groupId`'s (none for `null`). */
  function moveToGroup(paneId: string, groupId: string | null, created?: BroadcastGroup) {
    const groups = [...store.getState().groups, ...(created ? [created] : [])].map((group) => {
      const others = group.paneIds.filter((id) => id !== paneId);
      if (group.id === groupId) return { ...group, paneIds: [...others, paneId] };
      return others.length === group.paneIds.length ? group : { ...group, paneIds: others };
    });
    setGroups(groups);
    checkPrompts([paneId]);
  }

  return {
    store,
    stop,
    /** Makes a named group holding `paneId` (taken out of its previous group), and returns its id. */
    createGroup(name: string, paneId: string): string {
      const id = crypto.randomUUID();
      moveToGroup(paneId, id, { id, name, paneIds: [] });
      return id;
    },
    /** Moves `paneId` into an existing group, or out of every group with `null`. */
    joinGroup(paneId: string, groupId: string | null) {
      if (groupId !== null && !store.getState().groups.some((group) => group.id === groupId)) return;
      moveToGroup(paneId, groupId);
    },
    /** Keeps only the Terminals still in this Window's tabs (closed ones and ones moved away leave). */
    keepGroupMembers(paneIds: readonly string[]) {
      const open = new Set(paneIds);
      const { groups } = store.getState();
      if (groups.every((group) => group.paneIds.every((id) => open.has(id)))) return;
      setGroups(groups.map((group) => ({ ...group, paneIds: group.paneIds.filter((id) => open.has(id)) })));
    },
    /** Starts Broadcast to a named group, or stops it when it is the one running. */
    toggleGroup(groupId: string) {
      const { mode, groups } = store.getState();
      if (mode?.scope === "group" && mode.groupId === groupId) stop();
      else if (groups.some((group) => group.id === groupId)) start({ scope: "group", groupId });
    },
    /** Holds every Broadcast relay until `resume()`. */
    pause() {
      const { mode, paused } = store.getState();
      if (mode && !paused) store.setState({ paused: { byUser: true } });
    },
    updateWorkspace(paneId: string | undefined, tabIds: readonly string[], paneIds: readonly string[]) {
      activePaneId = paneId;
      openPanes = new Set(paneIds);
      const { mode, left, paused } = store.getState();
      if (mode && mode.scope === "tab" && !tabIds.includes(mode.tabId)) {
        stop();
        return;
      }
      const nextLeft = [...left].some((id) => !openPanes.has(id))
        ? new Set([...left].filter((id) => openPanes.has(id)))
        : undefined;
      const clearedPause = paused !== null && "paneId" in paused && !openPanes.has(paused.paneId);
      if (nextLeft || clearedPause) {
        store.setState({
          ...(nextLeft ? { left: nextLeft } : {}),
          ...(clearedPause ? { paused: null } : {}),
        });
      }
      if (clearedPause) checkPrompts(recipients().map(([id]) => id));
    },
    /** Each open pane's tab: a Terminal dragged into another tab broadcasts with that tab from now on. */
    followTabs(paneTabs: ReadonlyMap<string, string>) {
      const { writers } = store.getState();
      const moved = [...writers].filter(([paneId, writer]) => {
        const tabId = paneTabs.get(paneId);
        return tabId !== undefined && tabId !== writer.tabId;
      });
      if (moved.length === 0) return;
      const next = new Map(writers);
      for (const [paneId, writer] of moved) next.set(paneId, { ...writer, tabId: paneTabs.get(paneId)! });
      store.setState({ writers: next });
      checkPrompts(moved.map(([paneId]) => paneId));
    },
    toggle(scope: BroadcastScope, tabId: string) {
      const { mode } = store.getState();
      if (mode?.scope === scope && (scope === "window" || mode.tabId === tabId)) stop();
      else start({ scope, tabId });
    },
    /** Goes on after a pause; the prompts showing now no longer pause it, a later one does. */
    resume() {
      if (!store.getState().paused) return;
      resumedOver.clear();
      for (const [id, writer] of recipients()) {
        const prompt = promptOn(writer);
        if (prompt !== undefined) resumedOver.set(id, prompt);
      }
      store.setState({ paused: null });
    },
    /** A pane's In-terminal transfer started (`true`) or ended: it is out of Broadcast meanwhile. */
    setTransferring(paneId: string, on: boolean) {
      const { transferring } = store.getState();
      if (transferring.has(paneId) === on) return;
      const next = new Set(transferring);
      if (on) next.add(paneId);
      else next.delete(paneId);
      store.setState({ transferring: next });
      if (!on) checkPrompts([paneId]);
    },
    /** Brings a pane that left (its shell was replaced) back into the running Broadcast. */
    rejoin(paneId: string) {
      const { left } = store.getState();
      if (!left.has(paneId)) return;
      const remaining = new Set(left);
      remaining.delete(paneId);
      store.setState({ left: remaining });
      checkPrompts([paneId]);
    },
    /** A Terminal's screen changed (its output was parsed): pauses Broadcast if it now asks for a password. */
    screenChanged(paneId: string) {
      checkPrompts([paneId]);
    },
    register(
      tabId: string, paneId: string, write: Writer["write"],
      bracketedPaste = () => false, alternateScreen = () => false, details: WriterDetails = {},
      { cursorLine, newShell = false }: WriterOptions = {},
    ) {
      const writer: Writer = { tabId, write, bracketedPaste, alternateScreen, details, cursorLine };
      store.setState(({ writers, mode, left }) => ({
        writers: new Map(writers).set(paneId, writer),
        left: newShell && mode ? new Set(left).add(paneId) : left,
      }));
      if (!newShell) checkPrompts([paneId]);
      return () => {
        const { writers } = store.getState();
        // `followTabs` may have replaced the entry with a copy in another tab.
        if (writers.get(paneId)?.write !== writer.write) return;
        const remaining = new Map(writers);
        remaining.delete(paneId);
        store.setState({ writers: remaining });
      };
    },
    /** Freeze the audience before a paste can ask for approval. A reconnected shell is a new writer. */
    capture(paneId: string) {
      const route = captureRoute(paneId);
      if (!route?.broadcasts) return;
      return {
        canPaste: route.stillFocused,
        /** Every live peer shows the alternate screen. */
        alternateScreen: () => route.livePeers().every((writer) => writer.alternateScreen()),
        /** The live peers' panes, for a timed send to the same audience. */
        peerIds: () => route.livePeerEntries().map(([id]) => id),
        /** Pastes `text` into every live peer, each in its own bracketed-paste mode. */
        paste(text: string) {
          if (!route.stillFocused()) return;
          for (const writer of route.livePeers()) {
            const data = terminalPasteInput(text, writer.bracketedPaste(), false);
            if (data) void Promise.resolve(writer.write(data)).catch(() => undefined);
          }
        },
        /** Relays keyboard input as it is. */
        send(data: string) {
          if (!route.stillFocused()) return;
          for (const writer of route.livePeers()) {
            void Promise.resolve(writer.write(data)).catch(() => undefined);
          }
        },
      };
    },
    /** The open panes whose shell takes input now. */
    inputPanes(): string[] {
      return [...store.getState().writers.keys()].filter((id) => openPanes.has(id));
    },
    /**
     * One pane's live shell, typed into directly (no Broadcast relay). `live()` turns false for
     * good once the pane closes or its shell goes; a reconnected shell is a new writer.
     */
    inputTarget(paneId: string) {
      const writer = store.getState().writers.get(paneId);
      if (!writer || !openPanes.has(paneId)) return;
      return {
        live: () => openPanes.has(paneId) && store.getState().writers.get(paneId)?.write === writer.write,
        bracketedPaste: () => writer.bracketedPaste(),
        write: (data: string) => Promise.resolve(writer.write(data)),
        details: writer.details,
      };
    },
    /** Capture the focused shell and Broadcast audience before a Snippet can prompt for variables. */
    captureInput(paneId: string) {
      const route = captureRoute(paneId);
      if (!route) return;
      return {
        /** The Terminals `send` would type into now: the focused one and its live Broadcast peers. */
        recipients: () => 1 + route.livePeers().length,
        /** What the focused Terminal tells a Snippet: its shell, directory and selection. */
        details: () => route.source.details,
        /** The shell program of each Terminal `send` would type into, the focused one first. */
        shells: () => [route.source, ...route.livePeers()].map((writer) => writer.details.shell),
        async send(text: string, enter: boolean) {
          if (!route.stillFocused()) return false;
          await Promise.all([route.source, ...route.livePeers()].map(async (writer) => {
            const data = terminalPasteInput(text, writer.bracketedPaste(), enter);
            if (data) await writer.write(data);
          }));
          return true;
        },
      };
    },
  };
}

export type Broadcast = ReturnType<typeof createBroadcast>;

export const BroadcastPaneContext = createContext<{ broadcast: Broadcast; tabId: string; paneId: string } | undefined>(undefined);
