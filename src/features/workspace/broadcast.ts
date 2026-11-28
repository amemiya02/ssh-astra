import { createContext } from "react";
import { createStore } from "zustand/vanilla";
import { looksLikePasswordPrompt } from "@/features/terminal/secret-prompts";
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
  /** A recipient's screen asks for a password: input reaches the focused Terminal only until `resume()`. */
  paused: { paneId: string } | null;
  /** Panes whose shell was replaced while Broadcast was on: out of it until `rejoin(paneId)` or a new Broadcast. */
  left: ReadonlySet<string>;
}

export function isBroadcastRecipient({ mode, writers, left }: State, paneId: string): boolean {
  const writer = writers.get(paneId);
  return !!writer && !!mode && !left.has(paneId) && (mode.scope === "window" || mode.tabId === writer.tabId);
}

/** The pane is out of the running Broadcast because its shell was replaced (`rejoin` brings it back). */
export function leftBroadcast({ mode, writers, left }: State, paneId: string): boolean {
  const writer = writers.get(paneId);
  return !!writer && !!mode && left.has(paneId) && (mode.scope === "window" || mode.tabId === writer.tabId);
}

/** One in-memory Broadcast per window. A registration belongs to one live shell. */
export function createBroadcast() {
  const store = createStore<State>(() => ({ mode: null, writers: new Map(), paused: null, left: new Set() }));
  let activePaneId: string | undefined;
  let openPanes: ReadonlySet<string> = new Set();
  /** The prompt each pane showed when the user resumed: it does not pause Broadcast again. */
  const resumedOver = new Map<string, string>();

  const stop = () => store.setState({ mode: null, paused: null, left: new Set() });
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
      stillFocused: () => activePaneId === paneId && store.getState().writers.get(paneId) === source,
      /** The captured peers that are still open with the same shell, by pane id. */
      livePeerEntries() {
        const current = store.getState();
        if (current.mode !== mode || current.paused) return [];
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
      const { mode, left } = store.getState();
      if (mode && !tabIds.includes(mode.tabId)) stop();
      else if ([...left].some((id) => !openPanes.has(id))) {
        store.setState({ left: new Set([...left].filter((id) => openPanes.has(id))) });
      }
    },
    toggle(scope: BroadcastScope, tabId: string) {
      const { mode } = store.getState();
      if (mode?.scope === scope && (scope === "window" || mode.tabId === tabId)) stop();
      else {
        // A new Broadcast: every Terminal joins, and any one already asking for a password pauses it.
        resumedOver.clear();
        store.setState({ mode: { scope, tabId }, paused: null, left: new Set() });
        checkPrompts(recipients().map(([id]) => id));
      }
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
