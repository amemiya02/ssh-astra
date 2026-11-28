import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startI18n } from "@/i18n";
import { startSettings, type SettingsChange } from "@/lib/storage";
import { ShortcutCaptureContext, useWorkspaceShortcuts } from "@/features/workspace/use-workspace-shortcuts";
import { GlobalHotkeySetting } from "./global-hotkey-setting";

let root: Root;
let container: HTMLDivElement;
let revision = 0;
let save: ReturnType<typeof vi.fn<(section: string, value: unknown) => Promise<SettingsChange | void>>>;

const altSpace = { code: "Space", key: " ", mods: ["alt"] };

function Recorder() {
  const capture = useWorkspaceShortcuts("mac", () => undefined);
  return <ShortcutCaptureContext.Provider value={capture}><GlobalHotkeySetting /></ShortcutCaptureContext.Provider>;
}

/** The core's reply: what it registered, and whether it works. */
function registers(status = "active") {
  save.mockImplementation((section, value) => Promise.resolve({
    section,
    value: { ...(value as object), status: (value as { shortcut: unknown }).shortcut ? status : "off" },
    revision: ++revision,
  }));
}

async function render(saved: unknown) {
  save = vi.fn();
  registers();
  await startSettings({ load: async () => ({ globalHotkey: saved }), save });
  await act(async () => root.render(<Recorder />));
}

const recordButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Record global hotkey"]');
const alert = () => container.querySelector('[role="alert"]')?.textContent;

async function press(key: string, code: string, init: KeyboardEventInit = {}) {
  const button = recordButton()!;
  act(() => button.click());
  await act(async () => {
    button.dispatchEvent(new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true, ...init }));
  });
}

beforeEach(() => {
  startI18n();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("the global hotkey setting", () => {
  it("is off until keys are recorded, then registers and shows them", async () => {
    await render({ shortcut: null, status: "off" });
    expect(recordButton()!.textContent).toBe("Not set");
    await press(" ", "Space", { altKey: true });
    expect(save).toHaveBeenLastCalledWith("globalHotkey", { shortcut: altSpace, status: "off" });
    expect(recordButton()!.textContent).toBe("⌥Space");
    expect(alert()).toBeUndefined();
  });

  it("clears the recorded keys", async () => {
    await render({ shortcut: altSpace, status: "active" });
    const clear = container.querySelector<HTMLButtonElement>('button[aria-label="Clear global hotkey"]')!;
    await act(async () => clear.click());
    expect(save).toHaveBeenLastCalledWith("globalHotkey", { shortcut: null, status: "active" });
    expect(recordButton()!.textContent).toBe("Not set");
  });

  it("refuses keys other apps type with, without saving", async () => {
    await render({ shortcut: null, status: "off" });
    await press("c", "KeyC", { metaKey: true });
    expect(save).not.toHaveBeenCalled();
    expect(alert()).toBe("Other apps type with these keys or use them for their own commands. Add another modifier.");
  });

  it("says when the system or another app owns the keys, keeping the hotkey it had", async () => {
    await render({ shortcut: null, status: "off" });
    save.mockRejectedValue({ kind: "hotkeyTaken", message: "taken" });
    await press(" ", "Space", { altKey: true });
    expect(alert()).toBe("⌥Space is used by the system or another app. Record other keys.");
    expect(recordButton()!.textContent).toBe("Not set");
  });

  it("says when keys saved earlier could not be registered at startup", async () => {
    await render({ shortcut: altSpace, status: "taken" });
    expect(alert()).toBe("⌥Space is used by the system or another app. Record other keys.");
  });

  it("warns that in-app shortcuts on the same keys stop working", async () => {
    await render({ shortcut: { code: "KeyK", key: "k", mods: ["meta", "shift"] }, status: "active" });
    expect(container.textContent).not.toContain("also run");
    await render({ shortcut: { code: "KeyK", key: "k", mods: ["meta"] }, status: "active" });
    expect(container.textContent).toContain("In SSH Astra these keys also run Toggle command palette");
  });

  it("explains Wayland instead of offering to record", async () => {
    await render({ shortcut: null, status: "wayland" });
    expect(recordButton()).toBeNull();
    expect(container.textContent).toContain("Wayland doesn’t give apps global hotkeys.");
  });

  it("is unavailable without the desktop core (a plain browser)", async () => {
    await render(undefined);
    expect(recordButton()).toBeNull();
    expect(container.textContent).toContain("Global hotkeys aren’t available here.");
  });
});
