import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { toastStore } from "@/features/toasts/toastStore";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import i18n, { startI18n } from "@/i18n";
import { createSshKey, type LocalSshKey } from "@/lib/ipc/ssh-keys";
import { writeClipboardText } from "@/lib/ipc/system";
import { setSetting, startSettings } from "@/lib/storage";
import { ThemeProvider } from "@/theme/ThemeProvider";
import { SettingsPage } from "./SettingsPage";

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  isTauri: () => true,
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ setZoom: async () => {} }),
}));

vi.mock("@/lib/ipc/system", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/ipc/system")>(),
  writeClipboardText: vi.fn(),
}));

it("lists the SSH keys, copies public keys, creates a key and hides what privacy mode hides", async () => {
  startI18n();
  await i18n.changeLanguage("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.matchMedia ??= ((query: string) => ({
    matches: false, media: query, addEventListener() {}, removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  await startSettings({ load: async () => ({}), save: async () => {} });

  const publicKey = "ssh-ed25519 AAAAC3 me@laptop";
  const made = (name: string): LocalSshKey => ({
    name, path: `~/.ssh/${name}`, algorithm: "ssh-ed25519", fingerprint: `SHA256:${name}`, comment: "me@laptop", encrypted: false, publicKey,
  });
  let keys: LocalSshKey[] = [
    made("id_ed25519"),
    { ...made("old"), algorithm: null, fingerprint: null, comment: "", encrypted: true, publicKey: null },
  ];
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "ssh_keys_list") return { dir: "/home/me/.ssh", suggestedComment: "me@laptop", keys };
    if (command === "ssh_key_create") {
      const created = made((args as { request: { name: string } }).request.name);
      keys = [...keys, created];
      return created;
    }
    return undefined;
  });
  vi.mocked(writeClipboardText).mockResolvedValue(undefined);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const button = (label: string, scope: ParentNode = container) => [...scope.querySelectorAll("button")].find((b) => b.textContent === label)!;
  const rows = () => [...container.querySelectorAll("li")].map((row) => row.textContent);
  const dialog = () => document.querySelector('[role="dialog"]');

  try {
    await act(() => root.render(<ThemeProvider><SettingsPage /></ThemeProvider>));
    expect(invoke).not.toHaveBeenCalledWith("ssh_keys_list");
    await act(async () => button("SSH keys").click());
    expect(container.textContent).toContain("/home/me/.ssh");
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toContain("ssh-ed25519 · No passphrase · me@laptop");
    expect(rows()[0]).toContain("SHA256:id_ed25519");
    expect(rows()[1]).toContain("Type unknown · With a passphrase");
    expect(rows()[1]).toContain("Public key unknown");
    expect([...container.querySelectorAll("button")].filter((b) => b.textContent === "Copy public key")).toHaveLength(1);

    await act(async () => button("Copy public key").click());
    expect(writeClipboardText).toHaveBeenCalledWith(publicKey);
    await act(async () => button("Show in file manager").click());
    expect(invoke).toHaveBeenCalledWith("ssh_keys_reveal");

    await act(async () => button("New key…").click());
    expect(dialog()?.querySelector("input")?.value).toBe("id_ed25519_2");
    await act(async () => button("Create key", dialog()!).click());
    expect(invoke).toHaveBeenCalledWith("ssh_key_create", {
      request: { name: "id_ed25519_2", kind: "ed25519", comment: "me@laptop", passphrase: null },
    });
    expect(dialog()).toBeNull();
    expect(rows()).toHaveLength(3);
    expect(toastStore.getState().visible.map((toast) => toast.message(i18n.t))).toContain("Created the SSH key id_ed25519_2.");

    // Key sign-in setup or the palette made one.
    await act(async () => void await createSshKey({ name: "work", kind: "ed25519", comment: "", passphrase: null }));
    expect(rows()).toHaveLength(4);

    act(() => setSetting(privacyModeSetting, true));
    expect(rows()[0]).toContain("id_ed25519");
    expect(container.textContent).not.toContain("/home/me/.ssh");
    expect(container.textContent).not.toContain("me@laptop");
    expect(container.textContent).not.toContain("SHA256:");
    expect(button("Copy public key")).toBeUndefined();
    expect(button("Show in file manager")).toBeUndefined();
    act(() => setSetting(privacyModeSetting, false));

    vi.mocked(invoke).mockRejectedValueOnce({ kind: "homeUnavailable", message: "no home folder" });
    await act(async () => button("Refresh").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Could not read the SSH keys: no home folder");
  } finally {
    act(() => root.unmount());
    container.remove();
    setSetting(privacyModeSetting, false);
    vi.unstubAllGlobals();
  }
});
