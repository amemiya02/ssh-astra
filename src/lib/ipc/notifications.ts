import { invoke } from "@tauri-apps/api/core";

export interface NotificationText {
  title: string;
  body: string;
}

/** The tab a click on the notification goes back to, in this Window. */
export interface NotificationTarget {
  tab: string;
  /** Show it even while an app Window has focus: the caller found the tab hidden. */
  whileFocused?: boolean;
}

/** Posts an app-local notification, by default only if the native window is still in the background. */
export function showDesktopNotification(text: NotificationText, target?: NotificationTarget): Promise<void> {
  return invoke("notification_show", { ...text, ...target });
}

/** Requests an informational taskbar or Dock alert for this Window. */
export function requestDesktopAttention(): Promise<void> {
  return invoke("notification_request_attention");
}
