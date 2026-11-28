import type { Terminal } from "@xterm/xterm";
import type { TFunction } from "i18next";
import { commandFinishedNotice, shouldNotifyTrigger, type TabAttention, type TabNotify } from "@/features/notifications/notification-policy";
import { notificationSetting } from "@/features/notifications/notification-settings";
import { notifySystem, notifyTab } from "@/features/notifications/system-notifications";
import { restoringScreen } from "@/features/workspace/tab-window-move";
import { getSetting } from "@/lib/storage";
import type { FinishedShellCommand } from "./shellIntegration";

function plainText(text: string): string {
  // The program supplies this text. Keep it short and strip control characters
  // before giving it to the operating system.
  const clean = text.slice(0, 512).replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ").trim();
  return Array.from(clean).slice(0, 240).join("");
}

/** The tab a Terminal is in: its notification settings and whether the user is looking at it. */
export interface TerminalTab {
  id: string;
  notify: TabNotify;
  attention: TabAttention;
}

/** Tells about a finished command, by the tab's own setting or else the global long command one. */
export function notifyCommandFinished(host: string, { commandLine, durationMs, exitCode }: FinishedShellCommand, tab?: TerminalTab): void {
  const message = (t: TFunction) => {
    const command = commandLine === null ? "" : plainText(commandLine);
    return {
      title: t("notifications.longCommand.title", { host }),
      body: command
        ? t("notifications.longCommand.body", { command, exitCode })
        : t("notifications.longCommand.exitCode", { exitCode }),
    };
  };
  if (!tab) {
    notifySystem({ category: "longCommand", durationMs }, message);
    return;
  }
  const settings = getSetting(notificationSetting);
  const notice = commandFinishedNotice({
    tab: tab.notify,
    attention: tab.attention,
    longCommand: { enabled: settings.longCommand, thresholdMs: settings.longCommandThresholdSeconds * 1_000 },
    durationMs,
  });
  if (notice === "tab") notifyTab(tab.id, message);
  else if (notice === "longCommand") notifySystem({ category: "longCommand", durationMs }, message, tab.id);
}

/** Tells about new output in a tab that asked for it; the tab has already claimed the notice. */
export function notifyNewOutput(host: string, tabId: string): void {
  notifyTab(tabId, (t) => ({
    title: t("notifications.tabOutput.title", { host }),
    body: t("notifications.tabOutput.body"),
  }));
}

/** Tells that a Trigger fired, with the matched line, unless the user is looking at the tab. */
export function notifyTrigger(host: string, triggerName: string, line: string, tab: TerminalTab): void {
  if (!shouldNotifyTrigger(tab.attention)) return;
  notifyTab(tab.id, (t) => ({
    title: triggerName ? t("notifications.trigger.title", { name: plainText(triggerName), host }) : t("notifications.trigger.untitled", { host }),
    body: plainText(line),
  }));
}

/**
 * Follow iTerm2 OSC 9 and rxvt OSC 777 notification requests in Terminal output, except in a restored
 * screen (`restoringScreen`).
 */
export function watchTerminalNotifications(terminal: Terminal, onNotification: (body: string) => void): () => void {
  const message = terminal.parser.registerOscHandler(9, (data) => {
    // ConEmu subcommands use a numeric prefix for progress, directory changes and other requests.
    if (/^\d+;/.test(data)) return false;
    const body = plainText(data);
    if (body && !restoringScreen(terminal)) onNotification(body);
    return true;
  });
  const titled = terminal.parser.registerOscHandler(777, (data) => {
    if (!data.startsWith("notify;")) return false;
    const separator = data.indexOf(";", "notify;".length);
    if (separator < 0 || restoringScreen(terminal)) return true;
    const summary = plainText(data.slice("notify;".length, separator));
    const body = plainText(data.slice(separator + 1));
    if (summary || body) onNotification([summary, body].filter(Boolean).join("\n"));
    return true;
  });

  return () => {
    message.dispose();
    titled.dispose();
  };
}

/** Calls `onBell` for each bell in the Terminal's output, except in a restored screen (`restoringScreen`). */
export function watchTerminalBell(terminal: Terminal, onBell: () => void): () => void {
  const bell = terminal.onBell(() => {
    if (!restoringScreen(terminal)) onBell();
  });
  return () => bell.dispose();
}
