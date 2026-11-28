import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { isBroadcastRecipient, type Broadcast } from "@/features/workspace/broadcast";
import { getSetting, setSetting } from "@/lib/storage";
import { browseModes } from "./browse-mode";
import { dangersToConfirm, type DangerousCommand } from "./dangerous-commands";
import { DangerousCommandsQuestion } from "./DangerousCommands";
import { terminalSetting } from "./terminal-prefs";
import { TIMED_SEND_MAX_INTERVAL_MS, TIMED_SEND_MIN_INTERVAL_MS, timedSendLines } from "./timed-send";
import { startTimedSendRun, timedSendSetting, type TimedSendRequest } from "./timed-send-runs";

export interface TimedSendCandidate {
  paneId: string;
  label: string;
}

interface Props {
  broadcast: Broadcast;
  request: TimedSendRequest | null;
  /** The Window's Terminals, labelled; only those whose shell takes input are offered. */
  candidates: readonly TimedSendCandidate[];
  onClose(): void;
}

/** Asks for a text, an interval and the Terminals, then starts a timed send once dangerous commands are confirmed. */
export function TimedSendDialog({ request, onClose, ...props }: Props) {
  return (
    <Dialog open={request !== null} onOpenChange={(open) => !open && onClose()}>
      {request && (
        <DialogContent showCloseButton={false} onCloseAutoFocus={(event) => {
          // Back to the Terminal it was opened from (its pane in `TabPanels`).
          const terminal = document.getElementById(`pane-${request.paneId}`)?.querySelector<HTMLElement>(".xterm-helper-textarea");
          if (!terminal) return;
          event.preventDefault();
          terminal.focus();
        }}
          className="max-h-[calc(100vh-2rem)] max-w-[calc(100%-2rem)] overflow-y-auto sm:max-w-120">
          <TimedSendForm request={request} onClose={onClose} {...props} />
        </DialogContent>
      )}
    </Dialog>
  );
}

function TimedSendForm({ broadcast, request, candidates, onClose }: Props & { request: TimedSendRequest }) {
  const { t } = useTranslation();
  const ids = { text: useId(), interval: useId() };
  const [offered] = useState(() => {
    const live = new Set(broadcast.inputPanes());
    return candidates.filter(({ paneId }) => live.has(paneId));
  });
  const [chosen, setChosen] = useState<readonly string[]>(() => {
    const state = broadcast.store.getState();
    const audience = isBroadcastRecipient(state, request.paneId)
      ? offered.filter(({ paneId }) => isBroadcastRecipient(state, paneId)).map(({ paneId }) => paneId)
      : [];
    return offered.some(({ paneId }) => paneId === request.paneId) ? [...new Set([request.paneId, ...audience])] : audience;
  });
  const [text, setText] = useState(request.text);
  const [interval, setIntervalText] = useState(() => String(getSetting(timedSendSetting).intervalMs));
  const [dangers, setDangers] = useState<DangerousCommand[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const lines = timedSendLines(text);
  const intervalMs = /^\d+$/.test(interval.trim()) ? Number(interval.trim()) : NaN;
  const validInterval = intervalMs >= TIMED_SEND_MIN_INTERVAL_MS && intervalMs <= TIMED_SEND_MAX_INTERVAL_MS;
  const targets = offered.filter(({ paneId }) => chosen.includes(paneId)).map(({ paneId }) => paneId);
  const ready = lines.length > 0 && validInterval && targets.length > 0;

  const send = () => {
    if (targets.some((paneId) => browseModes.isOn(paneId))) {
      setDangers(null);
      setError(t("terminal.browse.inputBlocked"));
      return;
    }
    setSetting(timedSendSetting, { intervalMs });
    if (!startTimedSendRun({ broadcast, paneIds: targets, text, intervalMs })) {
      setDangers(null);
      setError(t("terminal.timedSend.unavailable"));
      return;
    }
    onClose();
  };

  if (dangers) {
    return <DangerousCommandsQuestion text={text} dangers={dangers} recipients={targets.length}
      onBack={() => setDangers(null)} onSend={send} />;
  }

  return (
    <form className="grid gap-4" onSubmit={(event) => {
      event.preventDefault();
      if (!ready) return;
      setError(null);
      const found = dangersToConfirm(text, { recipients: targets.length, confirm: getSetting(terminalSetting).confirmDangerousCommands });
      if (found.length > 0) setDangers(found);
      else send();
    }}>
      <DialogHeader>
        <DialogTitle>{t("terminal.timedSend.title")}</DialogTitle>
        <DialogDescription>{t("terminal.timedSend.body")}</DialogDescription>
      </DialogHeader>
      <div className="grid gap-1.5">
        <label htmlFor={ids.text} className="font-medium">{t("terminal.timedSend.text")}</label>
        <textarea
          id={ids.text}
          aria-label={t("terminal.timedSend.text")}
          autoFocus
          spellCheck={false}
          rows={6}
          dir="ltr"
          className="border-input bg-background focus-visible:ring-ring min-w-0 resize-y rounded-md border px-3 py-2 font-mono text-sm outline-none focus-visible:ring-1"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        <p className="text-muted-foreground text-xs" role="status">{t("terminal.timedSend.lines", { count: lines.length })}</p>
      </div>
      <div className="grid gap-1.5">
        <label htmlFor={ids.interval} className="font-medium">{t("terminal.timedSend.interval")}</label>
        <Input id={ids.interval} aria-label={t("terminal.timedSend.interval")} inputMode="numeric" className="w-28" value={interval}
          aria-invalid={!validInterval} onChange={(event) => setIntervalText(event.target.value)} />
        {!validInterval && (
          <p className="text-destructive text-xs">
            {t("terminal.timedSend.intervalRange", { min: TIMED_SEND_MIN_INTERVAL_MS, max: TIMED_SEND_MAX_INTERVAL_MS })}
          </p>
        )}
      </div>
      <fieldset className="grid min-w-0 gap-1.5">
        <legend className="mb-1 font-medium">{t("terminal.timedSend.targets")}</legend>
        {offered.length === 0
          ? <p className="text-muted-foreground text-xs">{t("terminal.timedSend.noTargets")}</p>
          : (
            <div className="border-border grid max-h-36 gap-1 overflow-y-auto rounded-md border p-2">
              {offered.map(({ paneId, label }) => (
                <label key={paneId} className="flex min-w-0 items-center gap-2">
                  <input type="checkbox" className="accent-primary" aria-label={label} checked={chosen.includes(paneId)}
                    onChange={(event) => setChosen(event.target.checked
                      ? [...chosen, paneId]
                      : chosen.filter((id) => id !== paneId))} />
                  <span className="truncate" title={label}>{label}</span>
                </label>
              ))}
            </div>
          )}
      </fieldset>
      {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" onClick={onClose}>{t("terminal.timedSend.cancel")}</Button>
        <Button type="submit" size="sm" disabled={!ready}>{t("terminal.timedSend.send")}</Button>
      </DialogFooter>
    </form>
  );
}
