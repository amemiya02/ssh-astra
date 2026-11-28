import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, expect, it, vi } from "vitest";
import { useNotificationTabs } from "./use-notification-tabs";

const listeners = new Map<string, (event: { payload: unknown }) => void>();
const unlisten = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    listen: async (event: string, listener: (event: { payload: unknown }) => void) => {
      listeners.set(event, listener);
      return unlisten;
    },
  }),
}));

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

it("shows the tab whose notification was clicked", async () => {
  const activate = vi.fn();
  function Probe() {
    useNotificationTabs(activate);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));

  act(() => listeners.get("notification-open-tab")!({ payload: "work" }));
  expect(activate).toHaveBeenCalledWith("work");

  await act(async () => root.unmount());
  expect(unlisten).toHaveBeenCalled();
});
