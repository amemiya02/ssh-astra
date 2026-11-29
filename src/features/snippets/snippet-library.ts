import { isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { readCommandError } from "@/lib/ipc/connect";
import type { HostId } from "@/lib/ipc/hosts";
import { listSnippets, watchSnippets, type Snippet } from "@/lib/ipc/snippets";

type Library = { status: "loading" } | { status: "ready"; snippets: Snippet[] } | { status: "error"; message: string };

export function visibleOnHost(snippet: Snippet, hostId?: HostId): boolean {
  return snippet.hostIds.length === 0 || (hostId !== undefined && snippet.hostIds.includes(hostId));
}

/** Every mounted library: a list one of them saves (the sidebar's edits) shows in the others (the Snippet bars). */
const mounted = new Set<(library: Library) => void>();

let following = false;

/** Once per Window: lists saved elsewhere (another Window, a sync, a Backup restore) reach every library. */
function followSavedLists() {
  if (following || !isTauri()) return;
  following = true;
  watchSnippets((snippets) => {
    for (const adopt of [...mounted]) adopt({ status: "ready", snippets });
  }).catch(() => {
    following = false;
  });
}

export function useSnippetLibrary() {
  const [library, setOwn] = useState<Library>({ status: "loading" });
  const current = useRef(library);
  const receive = useCallback((next: Library) => {
    current.current = next;
    setOwn(next);
  }, []);
  useEffect(() => {
    let loading = true;
    const adopt = (next: Library) => {
      loading = false;
      receive(next);
    };
    mounted.add(adopt);
    followSavedLists();
    void listSnippets().then(
      (snippets) => { if (loading) receive({ status: "ready", snippets }); },
      (error: unknown) => { if (loading) receive({ status: "error", message: readCommandError(error).message }); },
    );
    return () => {
      loading = false;
      mounted.delete(adopt);
    };
  }, [receive]);
  const setLibrary = useCallback((update: Library | ((library: Library) => Library)) => {
    const next = typeof update === "function" ? update(current.current) : update;
    if (next === current.current) return;
    if (next.status !== "ready") {
      receive(next);
      return;
    }
    for (const adopt of [...mounted]) adopt(next);
  }, [receive]);
  return [library, setLibrary] as const;
}
