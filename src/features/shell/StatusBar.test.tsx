import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { connectionHealths } from "@/features/connect/connection-health";
import { transferSetting } from "@/features/transfers/transfer-settings";
import { startI18n } from "@/i18n";
import type { Host } from "@/lib/ipc/hosts";
import { getSetting, setSetting } from "@/lib/storage";
import { ThemeProvider } from "@/theme/ThemeProvider";
import { StatusBar, type StatusInfo } from "./StatusBar";

let root: Root | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
  startI18n();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  connectionHealths.clear("web-pane");
  setSetting(transferSetting, { ...getSetting(transferSetting), speedLimit: 0 });
  document.body.innerHTML = "";
});

const web = { id: "web", name: "web", address: "10.0.0.5", port: 22, user: "deploy", auth: { type: "password" }, jumpHost: null, groupId: null, forwards: [] } as unknown as Host;

const info: StatusInfo = {
  connected: [web],
  reconnecting: [],
  forwards: [],
  transfers: { count: 0, bytesPerSecond: 0 },
  activeRemote: null,
};

describe("StatusBar: Connection health", () => {
  it("says on a Host's segment when its Connection is slow or does not answer", () => {
    const container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    act(() => root!.render(
      <ThemeProvider>
        <TooltipProvider>
          <StatusBar info={info} onShowForwards={() => {}} onOpenTransfers={() => {}} onOpenSettings={() => {}} />
        </TooltipProvider>
      </ThemeProvider>,
    ));
    const segment = () => container.querySelector("[data-health]")!.parentElement!;
    expect(segment().textContent).toBe("web");

    act(() => connectionHealths.report("web-pane", "web", "slow"));
    expect(segment().textContent).toBe("webSlow");
    expect(segment().getAttribute("title")).toBe("Connected to web · Slow");

    act(() => connectionHealths.report("web-pane", "web", "unresponsive"));
    expect(segment().textContent).toBe("webNot responding");
    expect(container.querySelector("[data-health]")!.className).toContain("bg-destructive");
  });
});

describe("StatusBar: transfers", () => {
  function render(status: StatusInfo) {
    const container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    act(() => root!.render(
      <ThemeProvider>
        <TooltipProvider>
          <StatusBar info={status} onShowForwards={() => {}} onOpenTransfers={() => {}} onOpenSettings={() => {}} />
        </TooltipProvider>
      </ThemeProvider>,
    ));
    return container;
  }

  it("marks the transfer summary with the speed limit while one is set", () => {
    const container = render({ ...info, transfers: { count: 2, bytesPerSecond: 512 * 1024 } });
    const badge = () => container.querySelector("[data-speed-limit]");
    expect(badge()).toBeNull();

    act(() => setSetting(transferSetting, { ...getSetting(transferSetting), speedLimit: 1024 * 1024 }));
    expect(badge()?.textContent).toBe("1 MiB/s");
    expect(badge()?.getAttribute("title")).toBe("Speed limit: 1 MiB/s");
    const segment = badge()!.closest("button")!;
    expect(segment.textContent).toBe("Transfers: 2 · 512 KiB/s1 MiB/s");
    expect(segment.getAttribute("aria-description")).toBe("Transfers: 2 · 512 KiB/s · Speed limit: 1 MiB/s");
  });
});
