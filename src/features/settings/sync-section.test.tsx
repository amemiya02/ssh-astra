import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { syncStore } from "@/features/sync/sync-store";
import { startI18n } from "@/i18n";
import type { SyncStatus } from "@/lib/ipc/sync";
import { SyncSettings } from "./sync-section";

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  invoke: vi.fn(async () => undefined),
}));

beforeAll(startI18n);

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const lastSync = Date.UTC(2026, 10, 28, 9, 30);
const on: SyncStatus = {
  phase: { type: "idle" },
  target: { kind: "folder", path: "/Users/me/Dropbox/astra" },
  lastSync,
  conflicts: [],
  keychain: true,
};

function show(status: SyncStatus) {
  act(() => syncStore.setState({ status }));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  act(() => root.render(<SyncSettings />));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  syncStore.setState({ status: null, setup: { type: "idle" } });
  vi.mocked(invoke).mockClear();
  vi.unstubAllGlobals();
});

const button = (text: string) => [...container.querySelectorAll("button")].find((item) => item.textContent === text);

it("offers to set sync up while it is off", () => {
  show({ ...on, phase: { type: "off" }, lastSync: null });
  expect(button("Set Up Sync…")).toBeTruthy();
  expect(button("Sync now")).toBeUndefined();
});

it("shows the target, the status, the last sync time and Sync now", () => {
  show(on);
  const text = container.textContent ?? "";
  expect(text).toContain("Folder: /Users/me/Dropbox/astra");
  expect(text).toContain("Up to date.");
  const date = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(new Date(lastSync));
  expect(text).toContain(`Last synced ${date}.`);
  act(() => button("Sync now")!.click());
  expect(invoke).toHaveBeenCalledWith("sync_now");
});

it("lists conflicts and sends the user's choice", () => {
  show({
    ...on,
    phase: { type: "conflicts", count: 1 },
    conflicts: [{
      kind: "host", id: "h1", name: "web-01", reason: "bothChanged",
      localAt: lastSync, remoteAt: lastSync, remoteBy: "Laptop",
    }],
  });
  expect(container.textContent).toContain("1 item changed on this and another computer.");
  expect(container.textContent).toContain("web-01");
  act(() => button("Keep the Other’s")!.click());
  expect(invoke).toHaveBeenCalledWith("sync_resolve", { kind: "host", id: "h1", keep: "remote" });
});

it("asks for the passphrase when it is wrong", () => {
  show({ ...on, phase: { type: "failed", kind: "wrongPassphrase" } });
  expect(container.textContent).toContain("Sync failed: Wrong passphrase or damaged sync file.");
  act(() => button("Enter Passphrase…")!.click());
  expect(syncStore.getState().setup).toEqual({ type: "unlock", busy: false, error: null });
});

it("names a WebDAV target by its address and asks for its password when the sign-in is refused", () => {
  const webdav = { kind: "webdav", url: "https://dav.example/sync", username: "me" } as const;
  show({ ...on, target: webdav, phase: { type: "failed", kind: "unauthorized" } });
  const text = container.textContent ?? "";
  expect(text).toContain("WebDAV: https://dav.example/sync");
  expect(text).toContain("Sync failed: The Sync target refused the sign-in.");
  expect(button("Enter Passphrase…")).toBeUndefined();
  act(() => button("Enter Password…")!.click());
  expect(syncStore.getState().setup).toEqual({ type: "password", busy: false, error: null });
});

it("gives a certificate failure its own reason", () => {
  show({ ...on, target: { kind: "webdav", url: "https://dav.example/sync", username: "me" }, phase: { type: "failed", kind: "certificate" } });
  expect(container.textContent).toContain("Sync failed: The Sync target’s certificate isn’t trusted.");
  expect(button("Enter Password…")).toBeUndefined();
});
