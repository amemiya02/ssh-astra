import { ArrowDownUp, BookmarkPlus, Cable, Eye, EyeOff, Gauge, Keyboard, Pause, Radio, ScrollText, Settings, Waypoints } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import { agentAccessSetting, setAgentAccess } from "@/features/agent/agent-access";
import { useConnectionHealths } from "@/features/connect/connection-health";
import { formatSize, formatSpeed } from "@/features/files/fileList";
import { forwardsSegment } from "@/features/forwards/status";
import { terminalSetting } from "@/features/terminal/terminal-prefs";
import { transferSetting } from "@/features/transfers/transfer-settings";
import type { BroadcastScope } from "@/features/workspace/broadcast";
import { privacyModeSetting, privateTarget, togglePrivacyMode, workspaceHostName } from "@/features/workspace/privacy-mode";
import type { ReconnectProgress } from "@/features/workspace/tabs";
import type { Host } from "@/lib/ipc/hosts";
import { watchTerminalLatency, type TerminalId, type TerminalSize } from "@/lib/ipc/terminal";
import { useSetting } from "@/lib/storage";
import { cn } from "@/lib/utils";
import { ThemeMenu } from "@/theme/ThemeMenu";
import { useResolvedShortcuts } from "@/features/workspace/shortcut-settings";
import { shortcutLabel } from "@/features/workspace/shortcuts";

/** What the status bar reports; every field is live state, never a placeholder. */
export interface StatusInfo {
  /** Hosts with a live Connection (a Terminal, "Connect only" or a running Port forward). */
  connected: Host[];
  /** Hosts whose Terminals are retrying a dropped Connection. */
  reconnecting: ({ host: Host } & ReconnectProgress)[];
  /** Running Port forwards, worded (`localhost:15432 → db:5432`). */
  forwards: string[];
  /** On-demand Port forwards listening with no Connection yet, worded the same way. */
  waitingForwards?: string[];
  transfers: { count: number; bytesPerSecond: number };
  updateNotice?: ReactNode;
  /** The Host of the focused remote Terminal. */
  activeRemote: Host | null;
  /** The focused remote Terminal and its current Connection, when connected. */
  activeTerminal?: { id: TerminalId; generation: number };
  /** The focused Terminal's (local or remote) columns and rows, once measured; none for other panes. */
  terminalSize?: TerminalSize;
  saveTemporaryHost?(): void;
  /**
   * The running Broadcast and its group: a preset (`tab`, `window`) or a named one (`groupName`).
   * `paused`: a recipient asks for a password (`prompt`) or the user paused it (`user`), and the
   * segment resumes Broadcast instead of turning it off.
   */
  broadcast?: {
    scope: BroadcastScope | "group";
    tabTitle?: string;
    groupName?: string;
    stop(): void;
    paused?: "prompt" | "user";
    pause?(): void;
    resume?(): void;
  } | null;
  /** The focused Terminal is in browse mode. */
  browse?: { stop(): void } | null;
  /** A two-stroke shortcut's leader, as labelled, while the window waits for its second key. */
  shortcutSequence?: string | null;
}

const emptyStatus: StatusInfo = {
  connected: [],
  reconnecting: [],
  forwards: [],
  transfers: { count: 0, bytesPerSecond: 0 },
  activeRemote: null,
};

/**
 * The 24px bottom bar: Connections, Port forwards and transfers on the left; the focused Terminal's
 * size, its Host, theme and Settings on the right.
 */
export function StatusBar({
  info = emptyStatus,
  onShowForwards,
  onOpenTransfers,
  onOpenSettings,
}: {
  info?: StatusInfo;
  /** Shows the sidebar's Port forwards view. */
  onShowForwards(): void;
  onOpenTransfers(): void;
  onOpenSettings(): void;
}) {
  const { t } = useTranslation();
  const settingsShortcut = shortcutLabel("settings", useResolvedShortcuts());
  const [privacyMode] = useSetting(privacyModeSetting);
  const [{ showLatency }] = useSetting(terminalSetting);
  const [{ speedLimit }] = useSetting(transferSetting);
  const healths = useConnectionHealths();
  const { connected, reconnecting, forwards, waitingForwards = [], transfers, activeRemote, activeTerminal, terminalSize, saveTemporaryHost, broadcast, browse, shortcutSequence, updateNotice } = info;
  const forwardsShown = forwardsSegment(forwards, waitingForwards, t);
  const transferStatus = transfers.bytesPerSecond > 0
    ? t("status.transfersSpeed", { count: transfers.count, speed: formatSize(Math.round(transfers.bytesPerSecond)) })
    : transfers.count > 0 ? t("status.transfers", { count: transfers.count }) : undefined;
  const limitText = speedLimit > 0 ? t("status.transferLimit", { speed: formatSpeed(speedLimit) }) : undefined;
  const transferDescription = [transferStatus, limitText].filter(Boolean).join(" · ") || undefined;
  const activeRemoteLabel = activeRemote && privateTarget(activeRemote, privacyMode);
  return (
    <footer className="text-muted-foreground bg-background flex h-6 shrink-0 items-stretch border-t text-xs">
      <StatusAlerts broadcast={broadcast} browse={browse} shortcutSequence={shortcutSequence} />
      <div role="status" className="flex min-w-0 flex-1 items-stretch overflow-hidden">
        {connected.length === 0 && reconnecting.length === 0 && <Segment>{t("status.noConnections")}</Segment>}
        {connected.map((host) => {
          const name = workspaceHostName(host, privacyMode);
          const health = healths.host(host.id);
          const healthText = health === "normal" ? undefined : t(`status.health.${health}`);
          return (
            <Segment
              key={host.id}
              title={healthText ? `${t("status.connectedTo", { hosts: name })} · ${healthText}` : t("status.connectedTo", { hosts: name })}
            >
              <span aria-hidden data-health={health} className={cn(
                "size-1.5 shrink-0 rounded-full",
                health === "normal"
                  ? "bg-success shadow-[0_0_0_2px_color-mix(in_oklab,var(--success)_22%,transparent)]"
                  : health === "slow"
                    ? "bg-warning shadow-[0_0_0_2px_color-mix(in_oklab,var(--warning)_24%,transparent)]"
                    : "bg-destructive motion-safe:animate-pulse shadow-[0_0_0_2px_color-mix(in_oklab,var(--destructive)_26%,transparent)]",
              )} />
              <span className="truncate">{name}</span>
              {healthText && (
                <span className={cn("shrink-0", health === "slow" ? "text-warning" : "text-destructive")}>{healthText}</span>
              )}
            </Segment>
          );
        })}
        {reconnecting.map(({ host, attempt, attempts }) => (
          <Segment key={host.id}>
            <span aria-hidden className="bg-warning size-1.5 shrink-0 animate-pulse rounded-full" />
            <span className="truncate tabular-nums">{t("status.reconnecting", {
              host: workspaceHostName(host, privacyMode), attempt, attempts,
            })}</span>
          </Segment>
        ))}
        {forwardsShown && (
          <Segment as="button" title={forwardsShown.title} onClick={onShowForwards}>
            <Waypoints className="size-3" aria-hidden />
            <span className="tabular-nums">{forwardsShown.text}</span>
          </Segment>
        )}
      </div>
      {updateNotice}
      <Segment
        as="button"
        title={t("transfers.open")}
        label={t("transfers.open")}
        description={transferDescription}
        onClick={onOpenTransfers}
      >
        <ArrowDownUp className="size-3 shrink-0" aria-hidden />
        <span className="truncate tabular-nums">{transferStatus ?? t("transfers.title")}</span>
        {limitText && (
          <span data-speed-limit title={limitText} className="text-warning flex shrink-0 items-center gap-0.5 tabular-nums">
            <Gauge className="size-3" aria-hidden />
            {formatSpeed(speedLimit)}
          </span>
        )}
      </Segment>
      {showLatency && activeRemote && (
        <Segment title={t("status.latencyHint")}>
          {activeTerminal ? (
            <ConnectionLatency key={`${activeTerminal.id}:${activeTerminal.generation}`} terminalId={activeTerminal.id} />
          ) : <span className="truncate">{t("status.latencyUnavailable")}</span>}
        </Segment>
      )}
      {terminalSize && (
        <Segment>
          <span data-terminal-size className="truncate tabular-nums" title={t("terminal.size.label", { cols: terminalSize.cols, rows: terminalSize.rows })}>
            {t("terminal.size.overlay", { cols: terminalSize.cols, rows: terminalSize.rows })}
          </span>
        </Segment>
      )}
      <div className="flex shrink-0 items-center gap-0.5 pr-1.5">
        {activeRemoteLabel && (
          <span className="mr-1 truncate font-mono" title={activeRemoteLabel}>
            {activeRemoteLabel}
          </span>
        )}
        {saveTemporaryHost && (
          <IconButton
            label={t("quickConnect.saveAsHost")}
            className="size-5"
            tooltipSide="top"
            onClick={saveTemporaryHost}
          >
            <BookmarkPlus className="size-3.5" aria-hidden />
          </IconButton>
        )}
        <IconButton
          label={t("privacyMode.label")}
          aria-pressed={privacyMode}
          tooltipSide="top"
          className="size-5 aria-pressed:bg-selected aria-pressed:text-primary"
          onClick={togglePrivacyMode}
        >
          {privacyMode ? <EyeOff className="size-3.5" aria-hidden /> : <Eye className="size-3.5" aria-hidden />}
        </IconButton>
        <ThemeMenu />
        <IconButton label={t("settings.open")} shortcut={settingsShortcut} className="size-5" onClick={onOpenSettings}>
          <Settings className="size-3.5" />
        </IconButton>
      </div>
    </footer>
  );
}

/**
 * The segments that say input goes somewhere unusual or nowhere: a two-stroke shortcut waiting for
 * its second key, Broadcast (running or paused), browse mode and Agent access. Focus mode keeps
 * them in view when the status bar is hidden.
 */
export function StatusAlerts({ broadcast, browse, shortcutSequence }: Pick<StatusInfo, "broadcast" | "browse" | "shortcutSequence">) {
  const { t } = useTranslation();
  const [{ enabled: agentEnabled }] = useSetting(agentAccessSetting);
  const broadcastStatus = broadcast?.scope === "group"
    ? t("broadcast.groupStatus", { name: broadcast.groupName })
    : broadcast?.tabTitle
      ? t("broadcast.namedTabStatus", { title: broadcast.tabTitle })
      : t(broadcast?.scope === "tab" ? "broadcast.tabStatus" : "broadcast.windowStatus");
  const broadcastGroup = broadcast?.scope === "group" ? broadcast.groupName
    : broadcast?.tabTitle ?? t(broadcast?.scope === "tab" ? "broadcast.thisTab" : "broadcast.thisWindow");
  return (
    <>
      {shortcutSequence && (
        <div
          role="status"
          aria-label={t("status.shortcutWaitingLabel", { keys: shortcutSequence })}
          title={t("status.shortcutWaitingLabel", { keys: shortcutSequence })}
          className="text-foreground flex min-w-0 items-center gap-1.5 border-r border-[var(--border-subtle)] px-2.5"
        >
          <Keyboard className="text-primary size-3 shrink-0" aria-hidden />
          <span className="truncate">{t("status.shortcutWaiting", { keys: shortcutSequence })}</span>
        </div>
      )}
      {broadcast?.paused && (
        <Segment
          as="button"
          label={t("broadcast.resume")}
          description={broadcast.paused === "prompt" ? t("broadcast.pausedToast") : undefined}
          title={t("broadcast.resume")}
          onClick={broadcast.resume}
        >
          <Pause className="text-warning size-3 shrink-0" aria-hidden />
          <span className="max-w-48 truncate">
            {broadcast.paused === "prompt" ? t("broadcast.paused") : t("broadcast.pausedStatus", { name: broadcastGroup })}
          </span>
        </Segment>
      )}
      {broadcast && !broadcast.paused && (
        <Segment
          as="button"
          label={t("broadcast.turnOff")}
          description={broadcastStatus}
          title={t("broadcast.turnOff")}
          onClick={broadcast.stop}
        >
          <Radio className="text-warning size-3 shrink-0" aria-hidden />
          <span className="max-w-40 truncate">{broadcastStatus}</span>
        </Segment>
      )}
      {broadcast && !broadcast.paused && broadcast.pause && (
        <Segment as="button" label={t("broadcast.pause")} title={t("broadcast.pause")} onClick={broadcast.pause}>
          <Pause className="size-3 shrink-0" aria-hidden />
        </Segment>
      )}
      {browse && (
        <Segment as="button" label={t("status.browseStop")} title={t("status.browseStop")} onClick={browse.stop}>
          <ScrollText className="text-primary size-3 shrink-0" aria-hidden />
          <span className="truncate">{t("status.browse")}</span>
        </Segment>
      )}
      {agentEnabled && (
        <Segment
          as="button"
          label={t("agentAccess.turnOff")}
          title={t("agentAccess.turnOff")}
          onClick={() => void setAgentAccess(false)}
        >
          <Cable className="text-primary size-3 shrink-0" aria-hidden />
          <span className="max-w-40 truncate">{t("agentAccess.enabled")}</span>
        </Segment>
      )}
    </>
  );
}

function ConnectionLatency({ terminalId }: { terminalId: TerminalId }) {
  const { t } = useTranslation();
  const [sample, setSample] = useState<number | null>(null);
  useEffect(() => watchTerminalLatency(terminalId, setSample), [terminalId]);
  return (
    <span className="truncate tabular-nums">
      {sample === null ? t("status.latencyUnavailable") : t("status.latency", { milliseconds: sample })}
    </span>
  );
}

/** One status bar segment, closed off by a thin divider; a `button` segment is clickable. */
function Segment({
  as = "div",
  title,
  label,
  description,
  onClick,
  children,
}: {
  as?: "div" | "button";
  title?: string;
  label?: string;
  description?: string;
  onClick?(): void;
  children: ReactNode;
}) {
  const className = "flex min-w-0 items-center gap-1.5 border-r border-[var(--border-subtle)] px-2.5";
  if (as === "button") {
    return (
      <button
        type="button"
        title={title}
        aria-label={label}
        aria-description={description}
        className={cn(className, "hover:bg-accent hover:text-foreground focus-visible:ring-ring/50 transition-colors duration-100 outline-none focus-visible:ring-2 focus-visible:ring-inset")}
        onClick={onClick}
      >
        {children}
      </button>
    );
  }
  return (
    <div title={title} className={className}>
      {children}
    </div>
  );
}
