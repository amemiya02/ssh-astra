import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { SegmentedControl } from "@/components/SegmentedControl";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { agentAccessSetting, setAgentAccess } from "@/features/agent/agent-access";
import { showToast } from "@/features/toasts/toastStore";
import {
  clearAgentActivity, listAgentActivity, restoreAgentBackup, type AgentActivity, type AgentActivityPage,
} from "@/lib/ipc/agent";
import { readCommandError } from "@/lib/ipc/connect";
import { useSetting } from "@/lib/storage";
import { SettingRow } from "./SettingRow";
import { settingRows } from "./setting-rows";
import { useSettingRowVisible } from "./settings-view";

export function AgentAccessSection() {
  const { t } = useTranslation();
  const [{ enabled }] = useSetting(agentAccessSetting);
  const showActivity = useSettingRowVisible(settingRows.agentActivity);
  return (
    <>
      <SettingRow setting={settingRows.agentAccess}>
        <SegmentedControl
          label={t("agentAccess.title")}
          value={enabled ? "on" : "off"}
          options={[
            { value: "on", label: t("settings.on") },
            { value: "off", label: t("settings.off") },
          ]}
          onChange={(value) => void setAgentAccess(value === "on")}
        />
      </SettingRow>
      {showActivity && <AgentActivityList />}
    </>
  );
}

function AgentActivityList() {
  const { t, i18n } = useTranslation();
  const [snapshot, setSnapshot] = useState<AgentActivityPage | "loading" | "loadFailed">("loading");
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState<"clearing" | "loadingOlder" | null>(null);
  const [restoring, setRestoring] = useState<AgentActivity | null>(null);

  useEffect(() => {
    let current = true;
    void listAgentActivity().then(
      (result) => { if (current) setSnapshot(result); },
      () => { if (current) setSnapshot("loadFailed"); },
    );
    return () => { current = false; };
  }, [revision]);

  async function clear() {
    setPending("clearing");
    try {
      await clearAgentActivity();
      setSnapshot({ records: [] });
    } catch {
      showToast((translate) => translate("agentAccess.activity.clearFailed"), "error");
    } finally {
      setPending(null);
    }
  }

  async function loadOlder(page: AgentActivityPage) {
    setPending("loadingOlder");
    try {
      const older = await listAgentActivity(page.nextBefore);
      setSnapshot({ records: [...page.records, ...older.records], nextBefore: older.nextBefore });
    } catch {
      showToast((translate) => translate("agentAccess.activity.loadFailed"), "error");
    } finally {
      setPending(null);
    }
  }

  const dateFormat = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: "medium", timeStyle: "medium" });
  const page = typeof snapshot === "object" ? snapshot : null;
  const status = typeof snapshot === "string" ? snapshot : snapshot.records.length === 0 ? "empty" : null;
  const busy = snapshot === "loading" || pending !== null;

  return (
    <div>
      <SettingRow setting={settingRows.agentActivity}>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={busy} onClick={() => {
            setSnapshot("loading");
            setRevision((value) => value + 1);
          }}>
            {t("agentAccess.activity.refresh")}
          </Button>
          <Button variant="outline" size="sm" disabled={busy || status === "empty"} onClick={() => void clear()}>
            {t("agentAccess.activity.clear")}
          </Button>
        </div>
      </SettingRow>
      {status && <p role="status" className="text-muted-foreground pb-3 text-xs">{t(`agentAccess.activity.${status}`)}</p>}
      {page && page.records.length > 0 && (
        <ul aria-label={t("agentAccess.activity.title")} className="divide-y border-t">
          {page.records.map((record, index) => {
            const { timestamp, tool, host, path, outcome, backup } = record;
            return (
            <li key={`${timestamp}-${index}`} className="space-y-1 py-2.5">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <span className="text-sm">
                  {tool === "unknown" ? t("agentAccess.activity.unknownTool") : <code>{tool}</code>}
                  <span className="text-muted-foreground ml-2 text-xs">{t(`agentAccess.activity.outcome.${outcome}`)}</span>
                </span>
                <time className="text-muted-foreground text-xs tabular-nums" dateTime={new Date(timestamp).toISOString()}>
                  {dateFormat.format(timestamp)}
                </time>
              </div>
              {host !== undefined && <bdi className="block text-xs wrap-anywhere">{host}</bdi>}
              {path !== undefined && <bdi className="text-muted-foreground block font-mono text-xs wrap-anywhere whitespace-pre-wrap">{path}</bdi>}
              {backup && path !== undefined && (
                <Button variant="outline" size="sm" className="mt-1" onClick={() => setRestoring(record)}>
                  {t("agentAccess.activity.restore.open")}
                </Button>
              )}
            </li>
            );
          })}
        </ul>
      )}
      <Dialog open={restoring !== null} onOpenChange={(open) => !open && setRestoring(null)}>
        {restoring && <RestoreBackupDialog record={restoring} onDone={() => setRestoring(null)} />}
      </Dialog>
      {page?.nextBefore && (
        <div className="border-t py-3">
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void loadOlder(page)}>
            {t(pending === "loadingOlder" ? "agentAccess.activity.loading" : "agentAccess.activity.loadOlder")}
          </Button>
        </div>
      )}
    </div>
  );
}

/** Asks before putting back the file an agent write replaced. */
function RestoreBackupDialog({ record, onDone }: { record: AgentActivity; onDone: () => void }) {
  const { t, i18n } = useTranslation();
  const [state, setState] = useState<"idle" | "restoring" | "notConnected" | "notFound" | "failed">("idle");
  const host = record.host ?? "";
  const time = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: "medium", timeStyle: "medium" })
    .format(record.timestamp);

  async function restore() {
    if (!record.backup) return;
    setState("restoring");
    try {
      const path = await restoreAgentBackup(record.backup);
      showToast((translate) => translate("agentAccess.activity.restore.done", { path }), "status");
      onDone();
    } catch (error) {
      const { kind } = readCommandError(error);
      setState(kind === "notConnected" ? "notConnected" : kind === "notFound" ? "notFound" : "failed");
    }
  }

  return (
    <DialogContent showCloseButton={false}>
      <DialogHeader>
        <DialogTitle>{t("agentAccess.activity.restore.title")}</DialogTitle>
        <DialogDescription>{t("agentAccess.activity.restore.description", { host, time })}</DialogDescription>
      </DialogHeader>
      <bdi className="bg-muted block rounded-md px-3 py-2 font-mono text-xs wrap-anywhere whitespace-pre-wrap">{record.path}</bdi>
      {state !== "idle" && state !== "restoring" && (
        <p role="alert" className="text-destructive text-xs">{t(`agentAccess.activity.restore.${state}`, { host })}</p>
      )}
      <DialogFooter>
        <Button variant="outline" autoFocus onClick={onDone}>{t("agentAccess.activity.restore.cancel")}</Button>
        <Button variant="destructive" disabled={state === "restoring"} onClick={() => void restore()}>
          {t("agentAccess.activity.restore.confirm")}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
