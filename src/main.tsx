import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { App } from "./App";
import { TooltipProvider } from "./components/ui/tooltip";
import { hostsStore } from "./features/hosts/hostsStore";
import { restoreBroadcastGroups, restoreWorkspaceLayout, workspaceLayoutSetting } from "./features/workspace/workspace-layout";
import { incomingTabMove } from "./features/workspace/tab-window-move";
import { savedScreens } from "./features/terminal/screen-history";
import { tabPanes, type TabsState } from "./features/workspace/tabs";
import { retainScreenSnapshots } from "./lib/ipc/screens";
import { workspaceSetting } from "./features/workspace/workspace-prefs";
import { startI18n } from "./i18n";
import { watchFrontendErrors } from "./lib/ipc/diagnostics";
import { tauriSettingsBackend } from "./lib/ipc/settings";
import { startupWorkspaces } from "./lib/ipc/windows";
import { privacySalt } from "./lib/ipc/system";
import { startPrivacySalt } from "./features/workspace/privacy-mode";
import { browserStore, getSetting, localStorageBackend, startSettings } from "./lib/storage";
import { applyInitialAppearance } from "./theme/theme";
import { ThemeProvider } from "./theme/ThemeProvider";

async function start() {
  // In the app, settings live in the settings file and older builds' localStorage
  // preferences are moved into it; in a plain browser (`pnpm dev`) they stay in localStorage.
  if (isTauri()) await startSettings(tauriSettingsBackend, getCurrentWebviewWindow().label === "main" ? browserStore() : undefined);
  else await startSettings(localStorageBackend(browserStore()));
  await applyInitialAppearance();
  if (isTauri()) await startPrivacySalt(privacySalt);
  startI18n();

  // Resolve Host ids from the saved workspace only after the Host list is available.
  await hostsStore.getState().load();
  const { tree } = hostsStore.getState();
  const mode = getSetting(workspaceSetting).restoreTabs;
  const incoming = isTauri() ? await incomingTabMove() : null;
  const savedLayout = getSetting(workspaceLayoutSetting);
  const initialTabs = incoming
    ? { tabs: [incoming.tab], activeId: incoming.tab.id }
    : restoreWorkspaceLayout(savedLayout, tree.hosts, mode);
  // Broadcast groups belong to their Window: a tab moved to a new Window arrives in none.
  const initialBroadcastGroups = incoming ? [] : restoreBroadcastGroups(savedLayout, initialTabs);
  const rawWorkspaces = isTauri() ? await startupWorkspaces() : [];
  const startupTabsAcrossWindows = rawWorkspaces?.map((layout) =>
    restoreWorkspaceLayout(workspaceLayoutSetting.parse(layout), tree.hosts, mode)) ?? null;
  if (startupTabsAcrossWindows) startupTabsAcrossWindows.push(initialTabs);
  // Restored panes show the screens they had; saved screens of panes no Window restored go.
  const paneIds = (state: TabsState) => state.tabs.flatMap(tabPanes).map((pane) => pane.id);
  if (!incoming) savedScreens.expect(paneIds(initialTabs));
  if (startupTabsAcrossWindows) void retainScreenSnapshots(startupTabsAcrossWindows.flatMap(paneIds)).catch(() => undefined);

  const root = document.getElementById("root");
  if (!root) throw new Error("#root element missing from index.html");

  createRoot(root).render(
    <StrictMode>
      <ThemeProvider>
        <TooltipProvider delayDuration={500} skipDelayDuration={300}>
          <App initialTabs={initialTabs} initialBroadcastGroups={initialBroadcastGroups} startupTabsAcrossWindows={startupTabsAcrossWindows} incomingMove={incoming?.ready} />
        </TooltipProvider>
      </ThemeProvider>
    </StrictMode>,
  );
}

if (isTauri()) watchFrontendErrors();
void start();
