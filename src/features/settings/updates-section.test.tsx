import { getVersion } from "@tauri-apps/api/app";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { updatesStore } from "@/features/updates/updatesStore";
import i18n, { startI18n } from "@/i18n";
import { ThemeProvider } from "@/theme/ThemeProvider";
import { settingRows } from "./setting-rows";
import { SettingsViewContext } from "./settings-view";
import { UpdatesSection } from "./updates-section";

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(async () => "0.6.3"),
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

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

beforeEach(async () => {
  await i18n.changeLanguage("en");
  updatesStore.setState({ status: { type: "idle" }, reviewOpen: false, bannerOpen: false });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  updatesStore.setState({ status: { type: "idle" }, reviewOpen: false, bannerOpen: false });
  vi.mocked(getVersion).mockClear();
});

async function renderSection() {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  const visibleRows = new Set([settingRows.version, settingRows.checkOnStartup]);
  await act(async () => {
    root!.render(
      <ThemeProvider>
        <TooltipProvider>
          <SettingsViewContext.Provider value={{ visibleRows, searching: false }}>
            <UpdatesSection />
          </SettingsViewContext.Provider>
        </TooltipProvider>
      </ThemeProvider>,
    );
  });
  return container;
}

describe("UpdatesSection", () => {
  it("shows an actionable update card with release notes and opens review on Update now", async () => {
    const view = await renderSection();
    expect(view.querySelector("[data-update-card]")).toBeNull();

    act(() => updatesStore.setState({
      status: { type: "available", version: "0.7.0", notes: "- **Faster** startup" },
      reviewOpen: false,
      bannerOpen: true,
    }));

    const card = view.querySelector('[data-update-card="available"]')!;
    expect(card).not.toBeNull();
    expect(card.textContent).toContain("SSH Astra 0.7.0 is available");
    expect(card.textContent).toContain("Current 0.6.3 → 0.7.0");
    expect(card.querySelector("li strong")?.textContent).toBe("Faster");

    const updateButton = [...card.querySelectorAll("button")].find((b) => b.textContent?.includes("Update now"))!;
    expect(updateButton).toBeDefined();
    act(() => updateButton.click());
    expect(updatesStore.getState().reviewOpen).toBe(true);
    expect(updatesStore.getState().bannerOpen).toBe(false);
  });

  it("shows download progress, restarting, failed install retry, up-to-date, and check error inline", async () => {
    const view = await renderSection();

    act(() => updatesStore.setState({
      status: { type: "downloading", version: "0.7.0", downloaded: 450, total: 1000 },
    }));
    const progress = view.querySelector('[role="progressbar"]')!;
    expect(progress.getAttribute("aria-valuenow")).toBe("45");
    expect(view.textContent).toContain("Downloading SSH Astra 0.7.0…");
    expect(view.textContent).toContain("45%");

    act(() => updatesStore.setState({ status: { type: "restarting", version: "0.7.0" } }));
    expect(view.querySelector('[data-update-card="restarting"]')?.textContent).toContain("Restarting into the new version…");

    act(() => updatesStore.setState({
      status: { type: "installFailed", version: "0.7.0", reason: "bad signature" },
      reviewOpen: false,
    }));
    const failed = view.querySelector('[data-update-card="installFailed"]')!;
    expect(failed.textContent).toContain("The update failed: bad signature");
    const retry = [...failed.querySelectorAll("button")].find((b) => b.textContent === "Retry update")!;
    act(() => retry.click());
    expect(updatesStore.getState().reviewOpen).toBe(true);

    act(() => updatesStore.setState({ status: { type: "upToDate" }, reviewOpen: false }));
    expect(view.querySelector('[data-update-card="upToDate"]')?.textContent).toContain("SSH Astra is up to date");

    act(() => updatesStore.setState({ status: { type: "checkFailed", reason: "offline" } }));
    const checkFailed = view.querySelector('[data-update-card="checkFailed"]')!;
    expect(checkFailed.textContent).toContain("Could not check for updates: offline");
    expect([...checkFailed.querySelectorAll("button")].some((b) => b.textContent === "Retry")).toBe(true);
  });
});
