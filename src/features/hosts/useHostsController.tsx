import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Dialog } from "@/components/ui/dialog";
import { ConnectPromptDialog } from "@/features/connect/ConnectPromptDialog";
import { connectionsStore, useConnections } from "@/features/connect/connectionsStore";
import { useConnectPromptQueue } from "@/features/connect/use-connect-prompt-queue";
import type { SshCommandHost } from "@/features/connect/ssh-command";
import { usePaletteActions } from "@/features/palette/palette-actions";
import { KeySetupDialogContent } from "@/features/ssh-keys/KeySetupDialog";
import { NewSshKeyDialogContent } from "@/features/ssh-keys/NewSshKeyDialog";
import { showToast } from "@/features/toasts/toastStore";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import { readCommandError } from "@/lib/ipc/connect";
import { testHostConnection } from "@/lib/ipc/connections";
import { clearHostAppFiles, endDurableTerminal, hostAppFiles, listDurableTerminals } from "@/lib/ipc/durable";
import type { ForwardDraft } from "@/lib/ipc/forwards";
import { durableTerminalSupport, isTemporaryHost, redetectHostOs, type Group, type GroupId, type Host, type HostDraft, type HostId, type HostImportSource, type ImportChoices, type ImportFormat, type ImportPreview, type TemporaryHost, cancelHostImport, previewHostImport } from "@/lib/ipc/hosts";
import { createSshKey, listSshKeys } from "@/lib/ipc/ssh-keys";
import { pickOpenPath, pickSavePath } from "@/lib/ipc/system";
import { HostBatchDialogContent, type BatchQuestion } from "./HostBatchDialog";
import { DurableTerminalsDialogContent, HostAppFilesDialogContent } from "./DurableDialogs";
import { ConfirmRemoveDialogContent, HostFormDialogContent, type Removal } from "./HostDialogs";
import { GroupDefaultsDialogContent } from "./GroupDefaultsDialog";
import type { HostBatchActions, HostListActions } from "./HostList";
import { HostImportDialogContent } from "./HostImportDialog";
import { ImportPreviewDialogContent } from "./ImportPreviewDialog";
import { emptyHostSelection, type HostSelection } from "./host-selection";
import { maxHostTags } from "./host-tags";
import { importReportSummary } from "./importReportSummary";
import { hostsStore, useHosts } from "./hostsStore";
import type { HostEditorFocus } from "./hostForm";
import { groupHosts } from "./hostTree";

/** Opening a Host's Terminal, SFTP and Port forwards is the workspace's business, not the controller's. */
export interface HostOpeners {
  open(host: Host): void;
  openAll(hosts: readonly Host[]): void;
  openSftp(host: Host): void;
  openForwards(host: Host): void;
  /** Opens a tab attached to Durable Terminal `id` on the Host (or shows the one that has it). */
  attachDurable(host: Host, id: string): void;
}

/**
 * Everything the Host list and Home share: the row actions, the Host editor, the delete and
 * import dialogs, "Connect only" questions, and the last action's error or notice. It lives in
 * `App` (always mounted), so a dialog opened from Home is not lost when the sidebar changes view.
 */
export interface HostsController {
  actions: HostListActions;
  batchActions: HostBatchActions;
  hostSelection: HostSelection;
  selectHosts(selection: HostSelection): void;
  /** New Hosts and Groups go inside the selected Group. */
  selectedGroupId: GroupId | null;
  selectGroup(id: GroupId): void;
  renamingGroupId: string | null;
  newHost(): void;
  /** Opens the Host editor filled from a pasted `ssh` command. */
  newHostFrom(command: SshCommandHost): void;
  openTemporaryHostEditor(host: TemporaryHost): void;
  createGroup(parentId: string | null): Promise<void>;
  /** Opens the source picker for importing Hosts. */
  openImport(): void;
  importHosts(): Promise<void>;
  exportHosts(): Promise<void>;
  /** The last action's error (alert) and notice (status), if any. */
  messages: ReactNode;
  /** Render once, anywhere: the Host editor, the delete confirmation, prompts and the import report. */
  dialogs: ReactNode;
}

/** The same chosen file or folder, read as source `kind` (~/.ssh/config has no other reading). */
function readAs(source: HostImportSource, kind: ImportFormat): HostImportSource {
  return source.kind === "sshConfig" ? source : { kind, path: source.path };
}

export function useHostsController(openers: HostOpeners, onTemporaryHostSaved: (host: Host) => void): HostsController {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const tree = useHosts((s) => s.tree);
  const [selection, setSelection] = useState<HostSelection | { groupId: GroupId }>(emptyHostSelection);
  const selectedGroupId = "groupId" in selection ? selection.groupId : null;
  const hostSelection = "groupId" in selection ? emptyHostSelection : selection;
  /** The Host editor: "new", a Host being edited, or closed. */
  const [editing, setEditing] = useState<Host | "new" | null>(null);
  // Where the editor opens (a connect error's "Choose a key"); reset with each edit.
  const [editFocus, setEditFocus] = useState<HostEditorFocus>();
  const closeEditor = () => {
    setEditing(null);
    setEditFocus(undefined);
  };
  /** What a new Host starts from: a pasted `ssh` command. */
  const [seed, setSeed] = useState<SshCommandHost | undefined>();
  const [removing, setRemoving] = useState<Removal | null>(null);
  const [batch, setBatch] = useState<BatchQuestion | null>(null);
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
  /** The Group whose defaults are being edited. */
  const [defaultsGroup, setDefaultsGroup] = useState<Group | null>(null);
  /** The Durable Terminal list or the app files of a Host, while open. */
  const [durableDialog, setDurableDialog] = useState<{ kind: "terminals" | "files"; host: Host } | null>(null);
  /** The Host whose Key sign-in setup is open. */
  const [keySetupHost, setKeySetupHost] = useState<Host | null>(null);
  const [newKeyOpen, setNewKeyOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const held = useConnections((s) => s.held);
  const connecting = useConnections((s) => s.connecting);
  /** Connect questions ("Connect only", Durable Terminals, Key sign-in setup), one at a time. */
  const { current: question, ask, answer, cancelAll } = useConnectPromptQueue();
  const [importDialog, setImportDialog] = useState<"source" | { preview: ImportPreview; source: HostImportSource } | null>(null);
  /** Counts the times the import dialog opened or closed, so a source read after it closed is dropped. */
  const importVisit = useRef(0);
  /** The outcome of the last export. */
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    void connectionsStore.getState().watch();
    // Unmounting mid-connect refuses the open questions so the backend stops waiting.
    return cancelAll;
  }, [cancelAll]);

  const store = hostsStore.getState;

  /** Runs a store change, showing why it failed instead of throwing. */
  const attempt = useCallback(
    async <T,>(
      change: () => Promise<T>,
      failed: "hosts.actionFailed" | "hosts.transfer.exportFailed" = "hosts.actionFailed",
    ): Promise<T | undefined> => {
      setActionError(null);
      setNotice(null);
      try {
        return await change();
      } catch (e) {
        const error = readCommandError(e);
        const message = error.kind === "hostTagLimit"
          ? t("hosts.batch.tagLimit", { host: error.details?.host, maxTags: maxHostTags })
          : error.message;
        setActionError(t(failed, { message }));
        return undefined;
      }
    },
    [t],
  );

  const transfer = useMemo(() => {
    const filters = [{ name: t("hosts.transfer.fileType"), extensions: ["json"] }];
    return {
      async exportHosts(ids?: readonly HostId[]) {
        const exported = await attempt(async () => {
          const title = t(ids ? "hosts.batch.export" : "hosts.transfer.export");
          const path = await pickSavePath({ title, defaultPath: "sshastra-hosts.json", filters });
          if (path) await hostsStore.getState().exportHosts(path, ids);
          return path;
        }, "hosts.transfer.exportFailed");
        if (exported) setNotice(t("hosts.transfer.exported"));
      },
      async importHosts() {
        setActionError(null);
        setNotice(null);
        try {
          const path = await pickOpenPath({ title: t("hosts.transfer.import"), filters });
          if (!path) return;
          const { hostsAdded: hosts, groupsAdded: groups, skippedHosts } = await hostsStore.getState().importHosts(path);
          showToast((translate) => {
            const added = translate("hosts.transfer.imported", { hosts, groups });
            return skippedHosts.length ? added + " " + translate("hosts.transfer.skipped", { names: skippedHosts.join(", ") }) : added;
          });
        } catch (e) {
          const { message } = readCommandError(e);
          showToast((translate) => translate("hosts.transfer.importFailed", { message }), "error");
        }
      },
    };
  }, [t, attempt]);

  const openImport = useCallback(() => {
    setActionError(null);
    setNotice(null);
    importVisit.current += 1;
    setImportDialog("source");
  }, []);

  const closeImport = (preview: boolean) => {
    importVisit.current += 1;
    setImportDialog(null);
    if (preview) void cancelHostImport().catch(() => {});
  };

  const previewSource = async (source: HostImportSource) => {
    const visit = importVisit.current;
    const preview = await previewHostImport(source);
    if (visit !== importVisit.current) {
      void cancelHostImport().catch(() => {});
      return;
    }
    setImportDialog({ preview, source });
  };

  const commitImport = async (id: number, source: HostImportSource["kind"], choices: ImportChoices) => {
    const report = await store().commitHostImport(id, choices);
    closeImport(false);
    showToast((t) => importReportSummary(t, report, source), report.issues.some((issue) => issue.dropped) ? "error" : "status");
  };

  usePaletteActions(
    useMemo(
      () => [
        { id: "hosts.import", title: t("hosts.transfer.import"), run: () => void transfer.importHosts() },
        { id: "hosts.export", title: t("hosts.transfer.export"), run: () => void transfer.exportHosts() },
        {
          id: "hosts.importSource",
          title: t("hosts.import.action"),
          keywords: t("hosts.import.keywords").split(" "),
          run: openImport,
        },
        {
          id: "sshKeys.new",
          title: t("sshKeys.new.paletteAction"),
          keywords: t("sshKeys.new.keywords").split(" "),
          run: () => setNewKeyOpen(true),
        },
      ],
      [t, transfer, openImport],
    ),
  );

  const selectGroup = (groupId: GroupId) => setSelection({ groupId });
  const selectOneHost = (id: HostId) => setSelection({ anchor: id, ids: [id] });

  const createGroup = async (parentId: string | null) => {
    const group = await attempt(() => store().createGroup(t("hosts.newGroupName"), parentId));
    if (group) {
      selectGroup(group.id);
      setRenamingGroupId(group.id);
    }
  };

  const actions: HostListActions = {
    open: openers.open,
    openSftp: openers.openSftp,
    openForwards: openers.openForwards,
    connectOnly: (host) => {
      setActionError(null);
      connectionsStore
        .getState()
        .connect(host.id, ask)
        .catch((e: unknown) => {
          const error = readCommandError(e);
          if (error.kind !== "cancelled") {
            setActionError(t("hosts.connectFailed", { name: host.name, message: error.message }));
          }
        });
    },
    disconnect: (host) => void attempt(() => connectionsStore.getState().disconnect(host.id)),
    isHeld: (host) => held.includes(host.id) || connecting.includes(host.id),
    durableTerminals: (host) => setDurableDialog({ kind: "terminals", host }),
    clearAppFiles: (host) => setDurableDialog({ kind: "files", host }),
    setUpKeySignIn: setKeySetupHost,
    edit: (host, focus) => {
      setEditFocus(focus);
      setEditing(host);
    },
    duplicate: async (host) => {
      const copy = await attempt(() => store().duplicateHost(host.id, t("hosts.copyName", { name: host.name })));
      if (copy) {
        selectOneHost(copy.id);
        setEditing(copy);
      }
    },
    remove: setRemoving,
    createGroup: (parentId) => void createGroup(parentId),
    startRename: setRenamingGroupId,
    editGroupDefaults: setDefaultsGroup,
    openGroup: (group) => {
      const ids = groupHosts(store().tree, group.id).map((host) => host.id);
      if (ids.length > 5) setBatch({ kind: "connect", ids, group: group.name });
      else connectSelection(ids);
    },
    rename: (id, name) => {
      setRenamingGroupId(null);
      void attempt(() => store().renameGroup(id, name));
    },
    cancelRename: () => setRenamingGroupId(null),
    move: (op) => void attempt(() => store().move(op)),
  };

  const connectSelection = (ids: readonly HostId[]) => {
    const saved = new Map(store().tree.hosts.map((host) => [host.id, host]));
    const targets = ids.map((id) => saved.get(id));
    if (targets.every((host) => host !== undefined)) openers.openAll(targets);
    else setActionError(t("hosts.batch.selectionChanged"));
  };

  const batchActions: HostBatchActions = {
    move: (ids, groupId) => void attempt(() => store().editHosts(ids, { kind: "move", groupId })),
    editTag: (ids, kind) => setBatch({ kind, ids }),
    remove: (ids) => setBatch({ kind: "delete", ids }),
    connect: (ids) => {
      if (ids.length > 5) setBatch({ kind: "connect", ids });
      else connectSelection(ids);
    },
    export: (ids) => void transfer.exportHosts(ids),
  };

  const temporary = editing && editing !== "new" && isTemporaryHost(editing) ? editing : undefined;
  /**
   * Saves the editor; a new Host goes into the selected Group, last, then the Port forwards a
   * pasted command brought. A rule that cannot be saved is reported; the Host stays saved.
   */
  const save = async (draft: HostDraft, id?: HostId, forwards: readonly ForwardDraft[] = []) => {
    if (temporary) return store().saveTemporaryHost(temporary.id, draft);
    const saved = await store().saveHost(draft, id, id ? undefined : selectedGroupId);
    let failed = 0;
    for (const forward of forwards) {
      try {
        await store().saveForward(saved.id, forward);
      } catch {
        failed += 1;
      }
    }
    if (failed) setActionError(t("sshCommand.forwardsFailed", { count: failed, host: saved.name }));
    return saved;
  };

  const messages = (actionError || notice) && (
    <>
      {actionError && (
        <p role="alert" className="text-destructive px-1 text-xs">
          {privacy.text(actionError)}
        </p>
      )}
      {notice && (
        <p role="status" className="text-muted-foreground px-1 text-xs">
          {privacy.text(notice)}
        </p>
      )}
    </>
  );

  const dialogs = (
    <>
      <Dialog open={editing !== null} onOpenChange={(open) => !open && closeEditor()}>
        {editing !== null && (
          <HostFormDialogContent
            host={editing === "new" ? undefined : tree.hosts.find((host) => host.id === editing.id) ?? editing}
            hosts={editing === "new" ? tree.hosts : tree.hosts.filter((h) => h.id !== editing.id)}
            groups={tree.groups}
            groupId={editing === "new" ? selectedGroupId : null}
            seed={editing === "new" ? seed : undefined}
            groupName={tree.groups.find((group) => group.id === (editing === "new" ? selectedGroupId : editing.groupId))?.name}
            save={save}
            testConnection={testHostConnection}
            redetectOs={redetectHostOs}
            durableSupport={durableTerminalSupport}
            listKeys={listSshKeys}
            focus={editing === "new" ? undefined : editFocus}
            onCancel={closeEditor}
            onSaved={(host) => {
              if (temporary) onTemporaryHostSaved(host);
              selectOneHost(host.id);
              closeEditor();
            }}
          />
        )}
      </Dialog>
      {question && <ConnectPromptDialog prompt={question} open onAnswer={answer} />}
      <Dialog open={durableDialog !== null} onOpenChange={(open) => !open && setDurableDialog(null)}>
        {durableDialog?.kind === "terminals" && (
          <DurableTerminalsDialogContent
            key={durableDialog.host.id}
            host={durableDialog.host}
            list={() => listDurableTerminals(durableDialog.host.id, ask)}
            end={(id) => endDurableTerminal(durableDialog.host.id, id, ask)}
            attach={(id) => openers.attachDurable(durableDialog.host, id)}
            onClose={() => setDurableDialog(null)}
          />
        )}
        {durableDialog?.kind === "files" && (
          <HostAppFilesDialogContent
            key={durableDialog.host.id}
            host={durableDialog.host}
            load={() => hostAppFiles(durableDialog.host.id, ask)}
            clear={() => clearHostAppFiles(durableDialog.host.id, ask)}
            onCleared={(dir) => {
              const name = durableDialog.host.name;
              setDurableDialog(null);
              showToast((t) => t("hosts.appFiles.cleared", { dir, host: name }));
            }}
            onClose={() => setDurableDialog(null)}
          />
        )}
      </Dialog>
      <Dialog open={keySetupHost !== null} onOpenChange={(open) => !open && setKeySetupHost(null)}>
        {keySetupHost && (
          <KeySetupDialogContent
            key={keySetupHost.id}
            host={keySetupHost}
            list={listSshKeys}
            create={createSshKey}
            setUp={(keyName, closed) => store().setUpKeySignIn(keySetupHost.id, keyName, (prompt) => ask(prompt, closed))}
            onClose={() => setKeySetupHost(null)}
          />
        )}
      </Dialog>
      <Dialog open={newKeyOpen} onOpenChange={setNewKeyOpen}>
        {newKeyOpen && (
          <NewSshKeyDialogContent list={listSshKeys} create={createSshKey} onClose={() => setNewKeyOpen(false)} />
        )}
      </Dialog>
      <Dialog open={importDialog !== null} onOpenChange={(open) => !open && closeImport(importDialog !== "source")}>
        {importDialog === "source" ? (
          <HostImportDialogContent onImport={previewSource} onClose={() => closeImport(false)} />
        ) : importDialog && (
          <ImportPreviewDialogContent
            key={importDialog.preview.id}
            preview={importDialog.preview}
            source={importDialog.source.kind}
            onCommit={(choices) => commitImport(importDialog.preview.id, importDialog.source.kind, choices)}
            onReadAs={(kind) => previewSource(readAs(importDialog.source, kind))}
            onCancel={() => closeImport(true)}
          />
        )}
      </Dialog>
      <Dialog open={defaultsGroup !== null} onOpenChange={(open) => !open && setDefaultsGroup(null)}>
        {defaultsGroup && (
          <GroupDefaultsDialogContent
            key={defaultsGroup.id}
            group={tree.groups.find((group) => group.id === defaultsGroup.id) ?? defaultsGroup}
            groups={tree.groups}
            hosts={tree.hosts}
            save={(id, defaults) => store().setGroupDefaults(id, defaults)}
            onClose={() => setDefaultsGroup(null)}
          />
        )}
      </Dialog>
      <Dialog open={removing !== null} onOpenChange={(open) => !open && setRemoving(null)}>
        {removing && (
          <ConfirmRemoveDialogContent
            removal={removing}
            onCancel={() => setRemoving(null)}
            onConfirm={() => {
              const target = removing;
              setRemoving(null);
              if (target.kind === "host") void attempt(() => store().deleteHost(target.host.id));
              else void attempt(() => store().deleteGroup(target.group.id));
            }}
          />
        )}
      </Dialog>
      <Dialog open={batch !== null} onOpenChange={(open) => !open && setBatch(null)}>
        {batch && (
          <HostBatchDialogContent
            question={batch}
            hosts={tree.hosts}
            onCancel={() => setBatch(null)}
            onConfirm={(tag) => {
              setBatch(null);
              const { kind, ids } = batch;
              if (kind === "connect") connectSelection(ids);
              else if (kind === "delete") void attempt(() => store().editHosts(ids, { kind: "delete" }));
              else void attempt(() => store().editHosts(ids, { kind: "tag", change: kind === "addTag" ? "add" : "remove", tag }));
            }}
          />
        )}
      </Dialog>
    </>
  );

  return {
    actions,
    batchActions,
    hostSelection,
    selectHosts: setSelection,
    selectedGroupId,
    selectGroup,
    renamingGroupId,
    newHost: () => {
      setSeed(undefined);
      setEditing("new");
    },
    newHostFrom: (command) => {
      setSeed(command);
      setEditing("new");
    },
    openTemporaryHostEditor: setEditing,
    createGroup,
    openImport,
    importHosts: transfer.importHosts,
    exportHosts: transfer.exportHosts,
    messages,
    dialogs,
  };
}
