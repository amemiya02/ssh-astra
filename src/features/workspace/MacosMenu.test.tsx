import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, expect, it, vi } from "vitest";
import { paletteActions } from "@/features/palette/palette-actions";
import { startI18n } from "@/i18n";
import { setMacosMenu } from "@/lib/ipc/windows";
import { MacosMenu } from "./MacosMenu";
import { resolveShortcuts } from "./shortcuts";

vi.mock(import("@tauri-apps/api/webviewWindow"), () => ({
  getCurrentWebviewWindow: () => ({
    listen: async () => () => {},
    onFocusChanged: async () => () => {},
    isFocused: async () => true,
  }) as never,
}));
vi.mock(import("@/lib/ipc/windows"), async (original) => ({ ...await original(), setMacosMenu: vi.fn(async () => {}) }));

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
});

it("offers Focus mode in the View menu with its shortcut, worded as the palette words it", async () => {
  const unregister = paletteActions.register([{ id: "shell.toggleFocusMode", title: "Leave Focus mode", run() {} }]);
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(
    <MacosMenu shortcuts={resolveShortcuts("mac", {})} canClosePane runWorkspaceCommand={() => {}} />,
  ));
  const spec = vi.mocked(setMacosMenu).mock.lastCall![0];
  expect(spec.view).toContainEqual({ id: "shell.toggleFocusMode", title: "Leave Focus mode", enabled: true, accelerator: "meta+shift+KeyF" });
  act(() => root.unmount());
  unregister();
});

it("gives a two-stroke shortcut no native accelerator, which would run it on the leader alone", async () => {
  const unregister = paletteActions.register([{ id: "shell.toggleFocusMode", title: "Enter Focus mode", run() {} }]);
  const shortcuts = resolveShortcuts("mac", {
    toggleFocusMode: { code: "KeyJ", key: "j", mods: ["meta"], then: { code: "KeyF", key: "f", mods: [] } },
  });
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<MacosMenu shortcuts={shortcuts} canClosePane runWorkspaceCommand={() => {}} />));
  const spec = vi.mocked(setMacosMenu).mock.lastCall![0];
  expect(spec.view).toContainEqual({ id: "shell.toggleFocusMode", title: "Enter Focus mode (⌘J F)", enabled: true });
  act(() => root.unmount());
  unregister();
});
