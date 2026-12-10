import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { unlistenLater } from "@/lib/utils";
import type { QuickConnectTarget } from "./hosts";

export type SshLinkTarget = QuickConnectTarget & { user: string };

/**
 * What an `ssh://` link or the `sshastra` command line asked this window to do (`LaunchRequest`
 * in `launch/cli.rs`). Hosts and Snippets are named by id or name, never by their contents.
 */
export type LaunchRequest =
  | { kind: "link"; target: SshLinkTarget }
  | { kind: "openHost"; host: string }
  | { kind: "runSnippet"; snippet: string; host: string | null };

/**
 * Reads an `ssh://` link with the parser launched links use (`launch/ssh_link.rs`): only the
 * destination, the password dropped, the local user when none is given. null when it is not one.
 */
export function parseSshLink(link: string): Promise<SshLinkTarget | null> {
  return invoke<SshLinkTarget | null>("ssh_link_parse", { link });
}

export function watchLaunches(receive: (requests: LaunchRequest[]) => void): () => void {
  let active = true;
  let reading = false;
  let pending = false;
  const drain = async () => {
    pending = true;
    if (reading || !active) return;
    reading = true;
    try {
      while (active && pending) {
        pending = false;
        const requests = await invoke<LaunchRequest[]>("take_launches");
        if (active && requests.length) receive(requests);
      }
    } catch {
      if (active) console.warn("Could not read pending launch requests");
    } finally {
      reading = false;
    }
  };

  // Listen before draining: requests that arrive during frontend startup stay in the native inbox.
  const subscription = getCurrentWebviewWindow().listen("launch-pending", () => void drain());
  void subscription.then(drain, () => {
    if (active) console.warn("Could not listen for launch requests");
  });
  const unlisten = unlistenLater(subscription);
  return () => {
    active = false;
    unlisten();
  };
}
