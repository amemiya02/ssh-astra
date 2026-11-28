import { isTauri } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useHosts } from "@/features/hosts/hostsStore";
import { visibleOnHost } from "@/features/snippets/snippet-library";
import { useSnippetRunner } from "@/features/snippets/use-snippet-runner";
import { showToast } from "@/features/toasts/toastStore";
import type { Broadcast } from "@/features/workspace/broadcast";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import type { Tab } from "@/features/workspace/tabs";
import { readCommandError } from "@/lib/ipc/connect";
import type { Host } from "@/lib/ipc/hosts";
import { watchLaunches, type LaunchRequest, type SshLinkTarget } from "@/lib/ipc/launches";
import { listSnippets, type Snippet } from "@/lib/ipc/snippets";
import { resolveReference, snippetTarget } from "./launch-requests";
import { SshLinkConfirmation } from "./SshLinkConfirmation";

const maxPendingRequests = 16;

/** A launched Snippet once its name, Host and Terminal are known. */
type SnippetRun = { snippet: Snippet; host: Host; paneId: string };
type Item = { id: number; request: LaunchRequest; run?: SnippetRun };

function reportError(message: string | null) {
  if (message) showToast(() => message, "error");
}

/**
 * Acts on what `ssh://` links and the `sshastra` command line ask of this window, one at a time:
 * a link connects and a Snippet runs only once the user confirms it here; a saved Host opens.
 */
export function LaunchRequests({ tabs, focusedPaneId, broadcast, onConnect, onOpenHost, onFocusPane }: {
  tabs: readonly Tab[];
  focusedPaneId: string | undefined;
  broadcast: Broadcast;
  onConnect(target: SshLinkTarget, host: Host | undefined): void;
  onOpenHost(host: Host): void;
  onFocusPane(paneId: string): void;
}) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const hosts = useHosts((state) => state.tree.hosts);
  const [items, setItems] = useState<Item[]>([]);
  // Read when a request is handled, so only a new request starts the work below.
  const latest = useRef({ tabs, focusedPaneId, hosts, privacy, t, onOpenHost });
  useLayoutEffect(() => {
    latest.current = { tabs, focusedPaneId, hosts, privacy, t, onOpenHost };
  });
  // The Terminal the last confirmed Snippet runs in, kept for the runner's own follow-up dialogs.
  const [runTarget, setRunTarget] = useState<SnippetRun | null>(null);
  // The confirmed Snippet waiting for its Terminal to take the focus.
  const runPending = useRef<Snippet | null>(null);
  const runner = useSnippetRunner({
    broadcast, paneId: runTarget?.paneId, hostId: runTarget?.host.id, host: runTarget?.host, reportError,
  });
  const cancel = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!isTauri()) return;
    let nextId = 0;
    return watchLaunches((requests) => {
      const arriving = requests.map((request) => ({ id: ++nextId, request }));
      setItems((previous) => [...previous, ...arriving].slice(0, maxPendingRequests));
    });
  }, []);

  const item = items[0];
  const done = (id: number) => setItems((previous) => previous.filter((entry) => entry.id !== id));

  // Opening a Host and finding a Snippet's Terminal need no answer; failures say why.
  useEffect(() => {
    if (!item || item.run) return;
    const { id, request } = item;
    const { privacy, t } = latest.current;
    const finish = () => setItems((previous) => previous.filter((entry) => entry.id !== id));
    if (request.kind === "openHost") {
      const host = resolveReference(latest.current.hosts, request.host);
      if (typeof host === "string") {
        showToast((t) => t(`launch.host.${host}`, { name: request.host }), "error");
      } else {
        latest.current.onOpenHost(host);
      }
      finish();
      return;
    }
    if (request.kind !== "runSnippet") return;
    let active = true;
    const fail = (message: string) => {
      if (!active) return;
      showToast(() => message, "error");
      finish();
    };
    void listSnippets().then((snippets) => {
      if (!active) return;
      const snippet = resolveReference(snippets, request.snippet);
      if (typeof snippet === "string") return fail(t(`launch.snippet.${snippet}`, { name: request.snippet }));
      let named: Host | undefined;
      if (request.host !== null) {
        const host = resolveReference(latest.current.hosts, request.host);
        if (typeof host === "string") return fail(t(`launch.host.${host}`, { name: request.host }));
        named = host;
      }
      const target = snippetTarget(latest.current.tabs, latest.current.focusedPaneId, named);
      if (target === "hostNotOpen") return fail(t("launch.hostNotOpen", { name: privacy.hostName(named!) }));
      if (target === "noFocusedTerminal") return fail(t("launch.noFocusedTerminal"));
      if (!visibleOnHost(snippet, target.host.id)) {
        return fail(t("launch.snippetNotOnHost", { snippet: snippet.name, host: privacy.hostName(target.host) }));
      }
      setItems((previous) => previous.map((entry) => entry.id === id ? { ...entry, run: { snippet, ...target } } : entry));
    }, (error: unknown) => fail(t("launch.snippet.unavailable", { message: readCommandError(error).message })));
    return () => {
      active = false;
    };
  }, [item]);

  // A Snippet types into the focused Terminal only, so it runs once its pane has the focus.
  const { run } = runner;
  useEffect(() => {
    const snippet = runPending.current;
    if (!snippet || !runTarget || focusedPaneId !== runTarget.paneId) return;
    runPending.current = null;
    run(snippet);
  }, [focusedPaneId, run, runTarget]);

  let dialog = null;
  if (item?.request.kind === "link") {
    const { id, request: { target } } = item;
    dialog = <SshLinkConfirmation key={id} target={target} onCancel={() => done(id)} onConnect={(host) => {
      done(id);
      onConnect(target, host);
    }} />;
  } else if (item?.run) {
    const { id, run: snippetRun } = item;
    const { snippet, host } = snippetRun;
    const text = snippet.steps?.length
      ? snippet.steps.flatMap((step) => step.type === "text" ? [step.text] : []).join("\n")
      : snippet.command;
    dialog = (
      <Dialog key={id} open onOpenChange={(open) => !open && done(id)}>
        <DialogContent showCloseButton={false} className="sm:max-w-120" onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancel.current?.focus();
        }}>
          <DialogHeader>
            <DialogTitle>{t("launch.runSnippet.title")}</DialogTitle>
            <DialogDescription>
              {t("launch.runSnippet.description", { snippet: snippet.name, host: privacy.hostName(host) })}
            </DialogDescription>
          </DialogHeader>
          {text && (
            <pre className="max-h-48 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap break-all" dir="ltr">
              {text}
            </pre>
          )}
          <DialogFooter>
            <Button ref={cancel} variant="outline" onClick={() => done(id)}>{t("tabs.cancel")}</Button>
            <Button onClick={() => {
              done(id);
              runPending.current = snippet;
              setRunTarget(snippetRun);
              onFocusPane(snippetRun.paneId);
            }}>{t("launch.runSnippet.run")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }
  return <>{dialog}{runner.dialog}</>;
}
