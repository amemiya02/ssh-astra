interface NotificationPolicy {
  foreground: boolean;
  enabled: boolean;
  terminal?: { now: number; lastSent?: number };
  command?: { durationMs: number; thresholdMs: number };
}

export function shouldSendNotification({ foreground, enabled, terminal, command }: NotificationPolicy): boolean {
  return !foreground && enabled
    && (terminal?.lastSent === undefined || terminal.now - terminal.lastSent >= 1000)
    && (!command || command.durationMs > command.thresholdMs);
}

/** What a tab asks to be told about, from its menu. Saved with the layout. */
export interface TabNotify {
  /** Every command that ends in the tab, however long it ran. */
  finish?: boolean;
  /** Output that arrives while the tab is not being watched. */
  output?: boolean;
}

/** Whether the user is looking at the tab: its Window has focus and it is the shown tab. */
export interface TabAttention {
  windowFocused: boolean;
  tabVisible: boolean;
}

const watched = ({ windowFocused, tabVisible }: TabAttention) => windowFocused && tabVisible;

/**
 * Which notification a finished command earns, if any. The tab's own setting wins over the
 * global long command one: it covers every command and also a hidden tab of a focused Window.
 */
export function commandFinishedNotice({ tab, attention, longCommand, durationMs }: {
  tab: TabNotify;
  attention: TabAttention;
  longCommand: { enabled: boolean; thresholdMs: number };
  durationMs: number;
}): "tab" | "longCommand" | null {
  if (watched(attention)) return null;
  if (tab.finish) return "tab";
  return !attention.windowFocused && longCommand.enabled && durationMs > longCommand.thresholdMs ? "longCommand" : null;
}

/** New output notifies once, then waits until the tab has been seen again. */
export function shouldNotifyOutput({ tab, attention, notifiedSinceSeen }: {
  tab: TabNotify;
  attention: TabAttention;
  notifiedSinceSeen: boolean;
}): boolean {
  return Boolean(tab.output) && !watched(attention) && !notifiedSinceSeen;
}

/** A Trigger that notifies does so unless the user is looking at its tab, where the output is in plain sight. */
export function shouldNotifyTrigger(attention: TabAttention): boolean {
  return !watched(attention);
}
