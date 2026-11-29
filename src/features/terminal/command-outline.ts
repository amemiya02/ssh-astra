import { useSyncExternalStore } from "react";
import type { CommandMark, CommandMarks } from "./command-marks";

/** What the Command outline reads from and does to one Terminal. */
export interface CommandOutlineSource {
  marks: Pick<CommandMarks, "commands" | "subscribe" | "outputText" | "canFold" | "folded" | "fold" | "unfold" | "foldAll" | "unfoldAll" | "screenText">;
  /** Scrolls the Terminal to the command and highlights it for a moment; false if it cannot be shown. */
  reveal(mark: CommandMark): boolean;
  /** Types the app's own command line plus Enter, only at an empty prompt; true once sent. */
  rerun(commandLine: string): boolean;
  /**
   * Run again: types a mark's command line plus Enter at an empty prompt, first asking when it is
   * not `trusted`. True once sent, or once the question takes the keyboard.
   */
  rerunCommand(mark: CommandMark): boolean;
}

/** The Command mark store of every mounted remote Terminal, by pane id. */
function createCommandOutlines() {
  const sources = new Map<string, CommandOutlineSource>();
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((listener) => listener());
  return {
    /** Offers a Terminal's Command marks while it is mounted; returns the unregister call. */
    register(paneId: string, source: CommandOutlineSource): () => void {
      sources.set(paneId, source);
      changed();
      return () => {
        if (sources.get(paneId) !== source) return;
        sources.delete(paneId);
        changed();
      };
    },
    get(paneId: string): CommandOutlineSource | undefined {
      return sources.get(paneId);
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const commandOutlines = createCommandOutlines();

export function useCommandOutlineSource(paneId: string): CommandOutlineSource | undefined {
  return useSyncExternalStore(commandOutlines.subscribe, () => commandOutlines.get(paneId));
}

const noCommands: readonly CommandMark[] = [];
const commandLists = new WeakMap<CommandOutlineSource, { subscribe(changed: () => void): () => void; read(): readonly CommandMark[] }>();

/** A source's commands as a snapshot that changes whenever one starts, ends or leaves the history. */
function commandList(source: CommandOutlineSource) {
  let list = commandLists.get(source);
  if (!list) {
    let snapshot = source.marks.commands();
    list = {
      subscribe(changed) {
        snapshot = source.marks.commands();
        return source.marks.subscribe(() => {
          snapshot = source.marks.commands();
          changed();
        });
      },
      read: () => snapshot,
    };
    commandLists.set(source, list);
  }
  return list;
}

const noSubscription = () => () => {};

export function useOutlineCommands(source: CommandOutlineSource | undefined): readonly CommandMark[] {
  const list = source && commandList(source);
  return useSyncExternalStore(list?.subscribe ?? noSubscription, list?.read ?? (() => noCommands));
}

/** Newest first, keeping those whose command line contains `query` (any case). */
export function filterCommands(commands: readonly CommandMark[], query: string): CommandMark[] {
  const needle = query.trim().toLocaleLowerCase();
  const shown = needle === ""
    ? [...commands]
    : commands.filter((mark) => mark.commandLine?.toLocaleLowerCase().includes(needle));
  return shown.reverse();
}
