import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { startI18n } from "@/i18n";
import type { OpenedBackup, RestorePreview } from "@/lib/ipc/backup";
import { BackupDialogs } from "./BackupDialogs";
import { createBackupFlow, type BackupApi } from "./backup-flow";

beforeAll(startI18n);

const empty: RestorePreview = { added: [], changed: [], removed: [], conflicts: [], clashes: [], settings: [], notices: [] };
const opened: OpenedBackup = {
  token: "backup-1",
  writtenAt: 1_764_300_000_000,
  writtenBy: "Studio Mac",
  merge: {
    ...empty,
    added: [{ kind: "snippet", id: "s1", name: "disk usage" }],
    conflicts: [{ kind: "host", id: "h1", name: "db-01", reason: "bothChanged" }],
    clashes: ["web-01"],
    settings: ["terminal.fontSize"],
  },
  replace: { ...empty, removed: [{ kind: "host", id: "h2", name: "scratch" }] },
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let api: BackupApi;
let flow: ReturnType<typeof createBackupFlow>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  api = {
    pickSavePath: vi.fn(async () => "/tmp/a.sshastra-backup"),
    pickOpenPath: vi.fn(async () => "/tmp/a.sshastra-backup"),
    exportBackup: vi.fn(async () => {}),
    openBackup: vi.fn(async () => opened),
    restoreBackup: vi.fn(async () => {}),
    discardBackup: vi.fn(async () => {}),
  };
  flow = createBackupFlow(api);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  act(() => root.render(<BackupDialogs flow={flow} />));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find((b) => b.textContent === name);

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

it("refuses to export until the passphrase is long enough and typed twice", async () => {
  act(() => flow.getState().startExport());
  const [passphrase, confirmation] = [...dialog()!.querySelectorAll<HTMLInputElement>("input[type=password]")];
  act(() => {
    type(passphrase!, "short");
    type(confirmation!, "short");
  });
  await act(async () => button("Choose File and Export")!.click());
  expect(dialog()!.textContent).toContain("at least 8 characters");
  expect(api.exportBackup).not.toHaveBeenCalled();
  act(() => {
    type(passphrase!, "a good passphrase");
    type(confirmation!, "a good passphrase");
  });
  await act(async () => button("Choose File and Export")!.click());
  expect(api.exportBackup).toHaveBeenCalledWith("/tmp/a.sshastra-backup", "a good passphrase");
});

it("previews a merge with its conflicts and name clashes, and a replace with its removals", async () => {
  await act(async () => flow.getState().startRestore());
  act(() => type(dialog()!.querySelector<HTMLInputElement>("input[type=password]")!, "a good passphrase"));
  await act(async () => button("Open")!.click());
  const text = () => dialog()!.textContent ?? "";
  expect(text()).toContain("Exported on Studio Mac");
  expect(text()).toContain("disk usage");
  expect(text()).toContain("Host db-01: use the Backup’s version");
  expect(text()).toContain("web-01");
  expect(text()).toContain("Portable settings that change: 1");
  expect(text()).not.toContain("scratch");

  act(() => dialog()!.querySelector<HTMLButtonElement>("[role=checkbox]")!.click());
  act(() => [...document.querySelectorAll<HTMLButtonElement>("[role=radio]")].find((b) => b.textContent === "Replace")!.click());
  expect(text()).toContain("Removed: 1");
  expect(text()).toContain("scratch");
  expect(text()).not.toContain("db-01");

  await act(async () => button("Restore")!.click());
  expect(api.restoreBackup).toHaveBeenCalledWith("backup-1", "replace", { clash: "skip", takeBackup: [] });
  expect(dialog()).toBeNull();
});
