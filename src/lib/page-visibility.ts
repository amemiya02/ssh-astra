import { useSyncExternalStore } from "react";

const pageVisible = () => document.visibilityState === "visible";
function subscribePageVisibility(changed: () => void) {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
}

/** Whether the Window's page is shown (not minimized or in the background), kept current. */
export function usePageVisible(): boolean {
  return useSyncExternalStore(subscribePageVisibility, pageVisible);
}
