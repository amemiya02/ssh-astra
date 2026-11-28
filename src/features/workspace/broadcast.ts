import { createContext } from "react";
import { createStore } from "zustand/vanilla";
import { terminalPasteInput } from "@/features/terminal/terminal-input";

export type BroadcastScope = "tab" | "window";
type Mode = { scope: BroadcastScope; tabId: string };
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

type Writer = {
  tabId: string;
  write(data: string): void | Promise<void>;
  bracketedPaste(): boolean;
  /** The shell's Terminal shows the alternate screen (a full-screen program). */
  alternateScreen(): boolean;
  details: WriterDetails;
};

interface State {
  mode: Mode | null;
  writers: ReadonlyMap<string, Writer>;
}

export function isBroadcastRecipient({ mode, writers }: State, paneId: string): boolean {
  const writer = writers.get(paneId);
  return !!writer && !!mode && (mode.scope === "window" || mode.tabId === writer.tabId);
}

/** One in-memory Broadcast per window. A registration belongs to one live shell. */
export function createBroadcast() {
  const store = createStore<State>(() => ({ mode: null, writers: new Map() }));
  let activePaneId: string | undefined;
  let openPanes: ReadonlySet<string> = new Set();

  const stop = () => store.setState({ mode: null });

  function captureRoute(paneId: string) {
    const state = store.getState();
    const { mode, writers } = state;
    const source = writers.get(paneId);
    if (activePaneId !== paneId || !source || !openPanes.has(paneId)) return;
    const peers = isBroadcastRecipient(state, paneId)
      ? [...writers].filter(([id]) => id !== paneId && openPanes.has(id) && isBroadcastRecipient(state, id))
      : [];
    return {
      source,
      broadcasts: isBroadcastRecipient(state, paneId),
      stillFocused: () => activePaneId === paneId && store.getState().writers.get(paneId) === source,
      /** The captured peers that are still open with the same shell, by pane id. */
      livePeerEntries() {
        const current = store.getState();
        if (current.mode !== mode) return [];
        return peers.filter(([id, writer]) => openPanes.has(id) && current.writers.get(id) === writer);
      },
      livePeers() {
        return this.livePeerEntries().map(([, writer]) => writer);
      },
    };
  }

  return {
    store,
    stop,
    updateWorkspace(paneId: string | undefined, tabIds: readonly string[], paneIds: readonly string[]) {
      activePaneId = paneId;
      openPanes = new Set(paneIds);
      const { mode } = store.getState();
      if (mode && !tabIds.includes(mode.tabId)) stop();
    },
    toggle(scope: BroadcastScope, tabId: string) {
      const { mode } = store.getState();
      if (mode?.scope === scope && (scope === "window" || mode.tabId === tabId)) stop();
      else store.setState({ mode: { scope, tabId } });
    },
    register(
      tabId: string, paneId: string, write: Writer["write"],
      bracketedPaste = () => false, alternateScreen = () => false, details: WriterDetails = {},
    ) {
      const writer: Writer = { tabId, write, bracketedPaste, alternateScreen, details };
      store.setState(({ writers }) => ({ writers: new Map(writers).set(paneId, writer) }));
      return () => {
        const { writers } = store.getState();
        if (writers.get(paneId) !== writer) return;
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
        live: () => openPanes.has(paneId) && store.getState().writers.get(paneId) === writer,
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
