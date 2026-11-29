import { describe, expect, it, vi } from "vitest";
import type { OpenedBackup, RestorePreview } from "@/lib/ipc/backup";
import { createBackupFlow, passphraseProblem, type BackupApi } from "./backup-flow";

const empty: RestorePreview = { added: [], changed: [], removed: [], conflicts: [], clashes: [], settings: [], notices: [] };

const opened: OpenedBackup = {
  token: "backup-1",
  writtenAt: 1_764_300_000_000,
  writtenBy: "Studio Mac",
  merge: { ...empty, conflicts: [{ kind: "host", id: "h1", name: "db", reason: "bothChanged" }], clashes: ["web"] },
  replace: { ...empty, removed: [{ kind: "host", id: "h2", name: "extra" }] },
};

function api(overrides: Partial<BackupApi> = {}): BackupApi {
  return {
    pickSavePath: vi.fn(async () => "/tmp/all.sshastra-backup"),
    pickOpenPath: vi.fn(async () => "/tmp/all.sshastra-backup"),
    exportBackup: vi.fn(async () => {}),
    openBackup: vi.fn(async () => opened),
    restoreBackup: vi.fn(async () => {}),
    discardBackup: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("passphraseProblem", () => {
  it("needs eight characters typed the same twice", () => {
    expect(passphraseProblem("1234567", "1234567")).toBe("tooShort");
    expect(passphraseProblem("口令口令口令口令", "口令口令口令口令")).toBeNull();
    expect(passphraseProblem("12345678", "12345679")).toBe("mismatch");
    expect(passphraseProblem("12345678", "12345678")).toBeNull();
  });
});

describe("export", () => {
  it("asks for a file after the passphrase and exports there", async () => {
    const backend = api();
    const flow = createBackupFlow(backend);
    flow.getState().startExport();
    expect(flow.getState().step).toEqual({ type: "export", busy: false, error: null });
    await expect(flow.getState().exportBackup("a good passphrase")).resolves.toBe(true);
    expect(backend.exportBackup).toHaveBeenCalledWith("/tmp/all.sshastra-backup", "a good passphrase");
    expect(flow.getState().step).toEqual({ type: "idle" });
  });

  it("stays open when the file picker is cancelled", async () => {
    const flow = createBackupFlow(api({ pickSavePath: vi.fn(async () => null) }));
    flow.getState().startExport();
    await expect(flow.getState().exportBackup("a good passphrase")).resolves.toBe(false);
    expect(flow.getState().step.type).toBe("export");
  });

  it("shows why an export failed", async () => {
    const flow = createBackupFlow(api({ exportBackup: vi.fn(async () => { throw { kind: "io", message: "disk full" }; }) }));
    flow.getState().startExport();
    await flow.getState().exportBackup("a good passphrase");
    expect(flow.getState().step).toEqual({ type: "export", busy: false, error: "io" });
  });
});

describe("restore", () => {
  it("picks a file, unlocks it and previews Merge without choices", async () => {
    const flow = createBackupFlow(api());
    await flow.getState().startRestore();
    expect(flow.getState().step).toEqual({ type: "unlock", path: "/tmp/all.sshastra-backup", busy: false, error: null });
    await flow.getState().unlock("a good passphrase");
    const step = flow.getState().step;
    expect(step.type).toBe("preview");
    if (step.type !== "preview") return;
    expect(step.mode).toBe("merge");
    expect(step.clash).toBe("skip");
    expect(step.takeBackup).toEqual([]);
  });

  it("reports a wrong passphrase and lets the user try again", async () => {
    const openBackup = vi.fn()
      .mockRejectedValueOnce({ kind: "backupWrongPassphrase", message: "wrong" })
      .mockResolvedValueOnce(opened);
    const flow = createBackupFlow(api({ openBackup }));
    await flow.getState().startRestore();
    await flow.getState().unlock("not it at all");
    expect(flow.getState().step).toMatchObject({ type: "unlock", error: "backupWrongPassphrase" });
    await flow.getState().unlock("a good passphrase");
    expect(flow.getState().step.type).toBe("preview");
  });

  it("restores with the mode, the name choice and the conflicts taking the Backup's version", async () => {
    const backend = api();
    const flow = createBackupFlow(backend);
    await flow.getState().startRestore();
    await flow.getState().unlock("a good passphrase");
    flow.getState().toggleConflict({ kind: "host", id: "h1" });
    flow.getState().setClash("rename");
    await expect(flow.getState().restore()).resolves.toBe(true);
    expect(backend.restoreBackup).toHaveBeenCalledWith("backup-1", "merge", {
      clash: "rename",
      takeBackup: [{ kind: "host", id: "h1" }],
    });
    expect(flow.getState().step).toEqual({ type: "idle" });
  });

  it("restores in Replace mode without conflict choices", async () => {
    const backend = api();
    const flow = createBackupFlow(backend);
    await flow.getState().startRestore();
    await flow.getState().unlock("a good passphrase");
    flow.getState().toggleConflict({ kind: "host", id: "h1" });
    flow.getState().setMode("replace");
    await flow.getState().restore();
    expect(backend.restoreBackup).toHaveBeenCalledWith("backup-1", "replace", { clash: "skip", takeBackup: [] });
  });

  it("forgets the opened Backup when the preview is cancelled", async () => {
    const backend = api();
    const flow = createBackupFlow(backend);
    await flow.getState().startRestore();
    await flow.getState().unlock("a good passphrase");
    flow.getState().cancel();
    expect(backend.discardBackup).toHaveBeenCalledWith("backup-1");
    expect(flow.getState().step).toEqual({ type: "idle" });
  });

  it("does nothing when no file is picked", async () => {
    const flow = createBackupFlow(api({ pickOpenPath: vi.fn(async () => null) }));
    await flow.getState().startRestore();
    expect(flow.getState().step).toEqual({ type: "idle" });
  });
});
