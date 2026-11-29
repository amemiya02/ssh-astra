import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import i18n from "@/i18n";
import { passphraseProblem } from "@/features/backup/backup-flow";
import { showToast } from "@/features/toasts/toastStore";
import type { RestorePreview } from "@/lib/ipc/backup";
import { readCommandError } from "@/lib/ipc/connect";
import * as ipc from "@/lib/ipc/sync";
import type { SyncStatus, SyncTargetConfig, TargetPreview } from "@/lib/ipc/sync";
import { pickOpenPath } from "@/lib/ipc/system";
import { createSnapshotWatch } from "@/lib/ipc/watchSnapshot";

/** The commands the store uses; a fake in tests. */
export interface SyncApi {
  watchSync(onChange: (status: SyncStatus) => void): Promise<SyncStatus>;
  pickFolder(): Promise<string | null>;
  previewSyncTarget(target: SyncTargetConfig, passphrase: string | null): Promise<TargetPreview>;
  enableSync(target: SyncTargetConfig, passphrase: string): Promise<void>;
  unlockSync(passphrase: string): Promise<void>;
}

/**
 * Where turning sync on stands. `join`: the target holds a sync file, so its passphrase is typed once;
 * `create`: it holds none, so a new passphrase is typed twice; `confirm`: what joining adds and which
 * items differ, before anything changes. `error` is a command error kind or a passphrase problem.
 */
export type SyncSetup =
  | { type: "idle" }
  | { type: "join"; target: SyncTargetConfig; busy: boolean; error: string | null }
  | { type: "create"; target: SyncTargetConfig; busy: boolean; error: string | null }
  | { type: "confirm"; target: SyncTargetConfig; passphrase: string; preview: RestorePreview; busy: boolean; error: string | null }
  /** The passphrase for a locked target, or after it changed on another computer. */
  | { type: "unlock"; busy: boolean; error: string | null };

export interface SyncState {
  /** `null` until the first status arrives. */
  status: SyncStatus | null;
  setup: SyncSetup;
  /** Loads the status and follows the backend's changes. Call once. */
  watch(): Promise<void>;
  /** Asks for a folder, then for its passphrase. */
  startSetup(): Promise<void>;
  join(passphrase: string): Promise<void>;
  /** True once sync is on. */
  create(passphrase: string, confirmation: string): Promise<boolean>;
  confirm(): Promise<boolean>;
  startUnlock(): void;
  unlock(passphrase: string): Promise<boolean>;
  cancel(): void;
}

const idle: SyncSetup = { type: "idle" };

/**
 * Sync as one Window sees it: the status pushed by the backend, never polled, and the dialogs that
 * turn it on. `notify` hears each new kind of failure once, until a round succeeds.
 */
export function createSyncStore(api: SyncApi, notify: (kind: string) => void): StoreApi<SyncState> {
  return createStore<SyncState>()((set, get) => {
    let noticed: string | null = null;
    const adopt = (status: SyncStatus) => {
      const { phase } = status;
      if (phase.type === "failed") {
        if (phase.kind !== noticed) notify(phase.kind);
        noticed = phase.kind;
      } else if (phase.type !== "syncing") {
        noticed = null;
      }
      set({ status });
    };
    const update = (step: SyncSetup) => (next: Partial<SyncSetup>) => {
      if (get().setup === step) set({ setup: { ...step, ...next } as SyncSetup });
    };
    const enable = async (target: SyncTargetConfig, passphrase: string, step: SyncSetup) => {
      try {
        await api.enableSync(target, passphrase);
        if (get().setup.type !== "idle") set({ setup: idle });
        return true;
      } catch (error) {
        update(step)({ busy: false, error: readCommandError(error).kind });
        return false;
      }
    };
    return {
      status: null,
      setup: idle,

      watch: createSnapshotWatch(api.watchSync, adopt, adopt),

      async startSetup() {
        if (get().setup.type !== "idle") return;
        const path = await api.pickFolder();
        if (!path || get().setup.type !== "idle") return;
        const target: SyncTargetConfig = { kind: "folder", path };
        try {
          const { existing } = await api.previewSyncTarget(target, null);
          if (get().setup.type !== "idle") return;
          set({ setup: { type: existing ? "join" : "create", target, busy: false, error: null } });
        } catch (error) {
          set({ setup: { type: "create", target, busy: false, error: readCommandError(error).kind } });
        }
      },

      async join(passphrase) {
        const step = get().setup;
        if (step.type !== "join" || step.busy) return;
        const busy = { ...step, busy: true, error: null };
        set({ setup: busy });
        try {
          const { preview } = await api.previewSyncTarget(step.target, passphrase);
          if (get().setup !== busy) return;
          if (!preview) {
            // The file went away meanwhile: start one with this passphrase.
            set({ setup: { type: "create", target: step.target, busy: false, error: null } });
            return;
          }
          set({ setup: { type: "confirm", target: step.target, passphrase, preview, busy: false, error: null } });
        } catch (error) {
          update(busy)({ busy: false, error: readCommandError(error).kind });
        }
      },

      async create(passphrase, confirmation) {
        const step = get().setup;
        if (step.type !== "create" || step.busy) return false;
        const problem = passphraseProblem(passphrase, confirmation);
        if (problem) {
          set({ setup: { ...step, error: problem } });
          return false;
        }
        const busy = { ...step, busy: true, error: null };
        set({ setup: busy });
        return enable(step.target, passphrase, busy);
      },

      async confirm() {
        const step = get().setup;
        if (step.type !== "confirm" || step.busy) return false;
        const busy = { ...step, busy: true, error: null };
        set({ setup: busy });
        return enable(step.target, step.passphrase, busy);
      },

      startUnlock() {
        if (get().setup.type === "idle") set({ setup: { type: "unlock", busy: false, error: null } });
      },

      async unlock(passphrase) {
        const step = get().setup;
        if (step.type !== "unlock" || step.busy) return false;
        const busy = { ...step, busy: true, error: null };
        set({ setup: busy });
        try {
          await api.unlockSync(passphrase);
          if (get().setup === busy) set({ setup: idle });
          return true;
        } catch (error) {
          update(busy)({ busy: false, error: readCommandError(error).kind });
          return false;
        }
      },

      cancel() {
        set({ setup: idle });
      },
    };
  });
}

/** One toast, in the Window the user is looking at. */
function notifyFailure(kind: string) {
  if (!document.hasFocus()) return;
  showToast((t) => t("sync.notice", { reason: t(syncFailureKey(kind)) }));
}

/** The copy of a failure kind. */
export function syncFailureKey(kind: string) {
  const known = [
    "conflict", "unauthorized", "certificate", "notFound", "unavailable", "unreachable", "io",
    "wrongPassphrase", "damaged", "passphraseTooShort", "local", "busy", "tooShort", "mismatch",
  ];
  return `sync.errors.${known.includes(kind) ? kind : "unknown"}` as "sync.errors.unknown";
}

/** The app's sync store, backed by the Tauri commands. */
export const syncStore = createSyncStore({
  watchSync: ipc.watchSync,
  pickFolder: () => pickOpenPath({ title: i18n.t("sync.setup.pickFolder"), directory: true }),
  previewSyncTarget: ipc.previewSyncTarget,
  enableSync: ipc.enableSync,
  unlockSync: ipc.unlockSync,
}, notifyFailure);

export function useSync<T>(selector: (state: SyncState) => T): T {
  return useStore(syncStore, selector);
}
