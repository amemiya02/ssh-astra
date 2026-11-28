import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, expect, it, vi } from "vitest";
import { startI18n } from "@/i18n";
import { getSetting, setSetting } from "@/lib/storage";
import { PathLinkTooltip } from "./PathLinkTooltip";
import { terminalSetting, type TerminalLinkOpen } from "./terminal-prefs";

beforeAll(startI18n);

function tooltipText(linkOpen: TerminalLinkOpen, remote: boolean, mac: boolean) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const original = getSetting(terminalSetting);
  setSetting(terminalSetting, { ...original, linkOpen });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    act(() => root.render(<PathLinkTooltip target={{ path: "/srv/app/server.js", kind: "file", size: 10 }} remote={remote} mac={mac} />));
    return container.textContent;
  } finally {
    act(() => root.unmount());
    container.remove();
    setSetting(terminalSetting, original);
    vi.unstubAllGlobals();
  }
}

it.each([
  ["click", true, true, "/srv/app/server.js · Click to show in the File panel · ⌘-click to edit"],
  ["modifierClick", true, true, "/srv/app/server.js · ⌘-click to show in the File panel · ⌘⇧-click to edit"],
  ["click", false, false, "/srv/app/server.js · Click to show in the file manager · Ctrl-click to open"],
  ["modifierClick", false, false, "/srv/app/server.js · Ctrl-click to show in the file manager · Ctrl+Shift-click to open"],
] as const)("with links opened by %s, names the clicks for a path (remote %s, macOS %s)", (linkOpen, remote, mac, text) => {
  expect(tooltipText(linkOpen, remote, mac)).toBe(text);
});
