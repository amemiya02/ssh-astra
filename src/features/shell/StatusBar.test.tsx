import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { connectionHealths } from "@/features/connect/connection-health";
import { startI18n } from "@/i18n";
import type { Host } from "@/lib/ipc/hosts";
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
