import { createStore } from "zustand/vanilla";
import i18n from "@/i18n";
import {
  backupExtension,
  discardBackup,
  exportBackup,
  openBackup,
  restoreBackup,
  type BackupItemKey,
  type NameClash,
  type OpenedBackup,
  type RestoreChoices,
  type RestoreMode,
} from "@/lib/ipc/backup";
import { readCommandError } from "@/lib/ipc/connect";
import { pickOpenPath, pickSavePath } from "@/lib/ipc/system";

/** The shortest passphrase a new Backup takes, in characters (the core's `MIN_PASSPHRASE_CHARS`). */
export const minPassphraseLength = 8;

/** Why a new passphrase cannot be used yet, or null. */
export function passphraseProblem(passphrase: string, confirmation: string): "tooShort" | "mismatch" | null {
  if ([...passphrase].length < minPassphraseLength) return "tooShort";
  return passphrase === confirmation ? null : "mismatch";
}

export interface BackupApi {
  pickSavePath(): Promise<string | null>;
  pickOpenPath(): Promise<string | null>;
  exportBackup(path: string, passphrase: string): Promise<void>;
  openBackup(path: string, passphrase: string): Promise<OpenedBackup>;
  restoreBackup(token: string, mode: RestoreMode, choices: RestoreChoices): Promise<void>;
  discardBackup(token: string): Promise<void>;
}

/** Where the export or restore dialog stands. `error` is a command error kind. */
export type BackupStep =
  | { type: "idle" }
  | { type: "export"; busy: boolean; error: string | null }
  | { type: "unlock"; path: string; busy: boolean; error: string | null }
  | {
    type: "preview";
    opened: OpenedBackup;
    mode: RestoreMode;
    clash: NameClash;
    takeBackup: BackupItemKey[];
    busy: boolean;
    error: string | null;
  };

export interface BackupFlow {
  step: BackupStep;
  startExport(): void;
  /** Asks where to save, then exports; true once written. */
  exportBackup(passphrase: string): Promise<boolean>;
  startRestore(): Promise<void>;
  unlock(passphrase: string): Promise<void>;
  setMode(mode: RestoreMode): void;
  setClash(clash: NameClash): void;
  toggleConflict(key: BackupItemKey): void;
  /** True once restored. */
  restore(): Promise<boolean>;
  cancel(): void;
}

const idle: BackupStep = { type: "idle" };
const sameKey = (a: BackupItemKey) => (b: BackupItemKey) => a.kind === b.kind && a.id === b.id;

export function createBackupFlow(api: BackupApi) {
  return createStore<BackupFlow>()((set, get) => {
    const preview = (update: (step: Extract<BackupStep, { type: "preview" }>) => Partial<Extract<BackupStep, { type: "preview" }>>) => {
      const { step } = get();
      if (step.type === "preview") set({ step: { ...step, ...update(step) } });
    };
    return {
      step: idle,
      startExport() {
        if (get().step.type === "idle") set({ step: { type: "export", busy: false, error: null } });
      },
      async exportBackup(passphrase) {
        const { step } = get();
        if (step.type !== "export" || step.busy) return false;
        const path = await api.pickSavePath();
        if (!path || get().step !== step) return false;
        set({ step: { type: "export", busy: true, error: null } });
        try {
          await api.exportBackup(path, passphrase);
          set({ step: idle });
          return true;
        } catch (error) {
          set({ step: { type: "export", busy: false, error: readCommandError(error).kind } });
          return false;
        }
      },
      async startRestore() {
        if (get().step.type !== "idle") return;
        const path = await api.pickOpenPath();
        if (path && get().step.type === "idle") set({ step: { type: "unlock", path, busy: false, error: null } });
      },
      async unlock(passphrase) {
        const { step } = get();
        if (step.type !== "unlock" || step.busy) return;
        set({ step: { ...step, busy: true, error: null } });
        try {
          const opened = await api.openBackup(step.path, passphrase);
          if (get().step.type !== "unlock") {
            void api.discardBackup(opened.token);
            return;
          }
          set({ step: { type: "preview", opened, mode: "merge", clash: "skip", takeBackup: [], busy: false, error: null } });
        } catch (error) {
          if (get().step.type === "unlock") set({ step: { ...step, busy: false, error: readCommandError(error).kind } });
        }
      },
      setMode(mode) {
        preview(() => ({ mode, error: null }));
      },
      setClash(clash) {
        preview(() => ({ clash }));
      },
      toggleConflict(key) {
        preview(({ takeBackup }) => ({
          takeBackup: takeBackup.some(sameKey(key)) ? takeBackup.filter((k) => !sameKey(key)(k)) : [...takeBackup, key],
        }));
      },
      async restore() {
        const { step } = get();
        if (step.type !== "preview" || step.busy) return false;
        set({ step: { ...step, busy: true, error: null } });
        const choices: RestoreChoices = step.mode === "merge"
          ? { clash: step.clash, takeBackup: step.takeBackup }
          : { clash: "skip", takeBackup: [] };
        try {
          await api.restoreBackup(step.opened.token, step.mode, choices);
          set({ step: idle });
          return true;
        } catch (error) {
          set({ step: { ...step, busy: false, error: readCommandError(error).kind } });
          return false;
        }
      },
      cancel() {
        const { step } = get();
        if (step.type === "preview") void api.discardBackup(step.opened.token).catch(() => {});
        set({ step: idle });
      },
    };
  });
}

const filters = () => [{ name: i18n.t("backup.fileType"), extensions: [backupExtension] }];

/** The app's flow, shared by Settings, the palette and the dialogs. */
export const backupFlow = createBackupFlow({
  pickSavePath: () => pickSavePath({
    title: i18n.t("backup.export.title"),
    defaultPath: `sshastra.${backupExtension}`,
    filters: filters(),
  }),
  pickOpenPath: () => pickOpenPath({ title: i18n.t("backup.restore.title"), filters: filters() }),
  exportBackup,
  openBackup,
  restoreBackup,
  discardBackup,
});
