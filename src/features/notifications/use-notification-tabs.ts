import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { useEffectEvent, useLayoutEffect } from "react";

/** A click on a notification that points at a tab: the core focuses its Window, this shows the tab. */
export function useNotificationTabs(activate: (tabId: string) => void) {
  const open = useEffectEvent((tabId: string) => activate(tabId));
  useLayoutEffect(() => {
    if (!isTauri()) return;
    let active = true;
    const subscription = getCurrentWebviewWindow().listen<string>("notification-open-tab", (event) => {
      if (active && typeof event.payload === "string") open(event.payload);
    });
    void subscription.catch((error: unknown) => console.warn("Could not listen for notification clicks", error));
    return () => {
      active = false;
      void subscription.then((unlisten) => unlisten(), () => undefined);
    };
  }, []);
}
