import { invoke } from "@tauri-apps/api/core";
import type { DurableTerminalAttach, TerminalId, TerminalSize } from "./terminal";

/** A pane's saved screen (mirrors `sshastra_core::terminal::ScreenSnapshot`). */
export interface ScreenSnapshot {
  /** The grid it was serialized at. */
  size: TerminalSize;
  /** The Terminal's output offset the screen had reached. */
  offset: number;
  /** The serialized screen and scrollback. */
  screen: string;
  /** For a Durable Terminal: where its output goes on after this screen. */
  durable?: Required<Omit<DurableTerminalAttach, "check">>;
  /** The front end's own state kept with the screen; repaired when read. */
  view: unknown;
}

/**
 * Saves `paneId`'s screen. For a Durable Terminal (`durable`) the core adds where its output
 * goes on, or saves nothing when it cannot tell. Nothing is saved in privacy mode.
 * Resolves whether it was saved.
 */
export function saveScreenSnapshot(
  paneId: string,
  terminalId: TerminalId | undefined,
  durable: boolean,
  snapshot: Omit<ScreenSnapshot, "durable">,
): Promise<boolean> {
  return invoke("screen_snapshot_save", { paneId, terminalId: terminalId ?? null, durable, snapshot });
}

export function loadScreenSnapshot(paneId: string): Promise<ScreenSnapshot | null> {
  return invoke("screen_snapshot_load", { paneId });
}

export function deleteScreenSnapshots(paneIds: readonly string[]): Promise<void> {
  return invoke("screen_snapshots_delete", { paneIds });
}

/** Deletes every saved screen except those of `paneIds`. */
export function retainScreenSnapshots(paneIds: readonly string[]): Promise<void> {
  return invoke("screen_snapshots_retain", { paneIds });
}

export function clearScreenSnapshots(): Promise<void> {
  return invoke("screen_snapshots_clear");
}
