import { isTauri } from "@tauri-apps/api/core";
import type { TFunction } from "i18next";
import i18n from "@/i18n";
import { showDesktopNotification, type NotificationText } from "@/lib/ipc/notifications";
import { privacyModeSetting, privateText } from "@/features/workspace/privacy-mode";
import { getSetting } from "@/lib/storage";
import { shouldSendNotification } from "./notification-policy";
import { notificationSetting, type NotificationCategory } from "./notification-settings";

type NotificationSource =
  | { category: Exclude<NotificationCategory, "terminal" | "longCommand"> }
  | { category: "longCommand"; durationMs: number }
  | { category: "terminal"; terminal: AbortSignal };

const lastTerminalMessage = new WeakMap<AbortSignal, number>();

/** The text as privacy mode shows it: stand-ins for addresses (`hideAddresses`). */
function shown(text: NotificationText): NotificationText {
  const privacyMode = getSetting(privacyModeSetting);
  return { title: privateText(text.title, privacyMode), body: privateText(text.body, privacyMode) };
}

/**
 * Localized, best-effort desktop notifications. Callers also keep their in-app feedback.
 * With a `tab`, a click on the notification goes back to that tab.
 */
export function notifySystem(source: NotificationSource, message: (t: TFunction) => NotificationText, tab?: string): void {
  if (!isTauri()) return;

  const terminal = source.category === "terminal" ? source.terminal : undefined;
  if (terminal?.aborted) return;
  const now = performance.now();
  const settings = getSetting(notificationSetting);
  if (!shouldSendNotification({
    foreground: document.hasFocus(),
    enabled: settings[source.category],
    terminal: terminal && { now, lastSent: lastTerminalMessage.get(terminal) },
    command: source.category === "longCommand"
      ? { durationMs: source.durationMs, thresholdMs: settings.longCommandThresholdSeconds * 1_000 }
      : undefined,
  })) return;

  if (terminal) lastTerminalMessage.set(terminal, now);
  void showDesktopNotification(shown(message(i18n.t)), tab === undefined ? undefined : { tab }).catch(() => undefined);
}

/**
 * A notification a tab asked for from its menu. The caller has already applied the policy
 * (`commandFinishedNotice`, `shouldNotifyOutput`), so it shows while a hidden tab's Window has focus too.
 */
export function notifyTab(tab: string, message: (t: TFunction) => NotificationText): void {
  if (!isTauri()) return;
  void showDesktopNotification(shown(message(i18n.t)), { tab, whileFocused: true }).catch(() => undefined);
}
