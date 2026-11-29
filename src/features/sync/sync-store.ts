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
  previewSyncTarget(target: SyncTargetConfig, passphrase: string | null, password: string | null): Promise<TargetPreview>;
  enableSync(target: SyncTargetConfig, passphrase: string, password: string | null): Promise<void>;
  unlockSync(passphrase: string): Promise<void>;
  setSyncPassword(password: string): Promise<void>;
  /** Whether this computer has `git`. */
  gitAvailable(): Promise<boolean>;
}

/**
 * Where turning sync on stands. `choose`: a folder, a WebDAV address or a git repository; `webdav`: its
 * URL, user name and password; `git`: the repository's URL and branch; `join`: the target holds a sync file, so its passphrase is typed once; `create`: it holds
 * none, so a new passphrase is typed twice; `confirm`: what joining adds and which items differ, before
 * anything changes. `password` is a WebDAV target's, kept until sync turns on. `error` is a command error
 * kind or a passphrase or address problem.
 */
export type SyncSetup =
  | { type: "idle" }
  | { type: "choose" }
  | { type: "webdav"; busy: boolean; error: string | null }
  | { type: "git"; busy: boolean; error: string | null }
  | { type: "join"; target: SyncTargetConfig; password: string | null; busy: boolean; error: string | null }
  | { type: "create"; target: SyncTargetConfig; password: string | null; busy: boolean; error: string | null }
  | {
    type: "confirm"; target: SyncTargetConfig; password: string | null; passphrase: string; preview: RestorePreview;
    busy: boolean; error: string | null;
  }
  /** The passphrase for a locked target, or after it changed on another computer. */
  | { type: "unlock"; busy: boolean; error: string | null }
  /** The WebDAV target's password, after the target refused the saved one. */
  | { type: "password"; busy: boolean; error: string | null };

export interface SyncState {
  /** `null` until the first status arrives. */
  status: SyncStatus | null;
  setup: SyncSetup;
  /** Whether this computer has `git` (asked when setup starts); `null` until known. */
  git: boolean | null;
  /** Loads the status and follows the backend's changes. Call once. */
  watch(): Promise<void>;
  /** Asks what kind of target to use. */
  startSetup(): void;
  /** Asks for a folder, then for its passphrase. */
  chooseFolder(): Promise<void>;
  chooseWebDav(): void;
  /** Checks the WebDAV address and sign-in, then asks for the passphrase. */
  openWebDav(url: string, username: string, password: string): Promise<void>;
  /** Only once `git` is known to be there. */
  chooseGit(): void;
  /** Checks the repository (a blank branch is `main`), then asks for the passphrase. */
  openGit(url: string, branch: string): Promise<void>;
  join(passphrase: string): Promise<void>;
  /** True once sync is on. */
  create(passphrase: string, confirmation: string): Promise<boolean>;
  confirm(): Promise<boolean>;
  startUnlock(): void;
  unlock(passphrase: string): Promise<boolean>;
  startPassword(): void;
  setPassword(password: string): Promise<boolean>;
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
    /** Where `target` stands: its passphrase is asked once (`join`) or created (`create`). */
    const open = async (target: SyncTargetConfig, password: string | null, from: SyncSetup) => {
      try {
        const { existing } = await api.previewSyncTarget(target, null, password);
        if (get().setup !== from) return;
        set({ setup: { type: existing ? "join" : "create", target, password, busy: false, error: null } });
      } catch (error) {
        const kind = readCommandError(error).kind;
        if (from.type === "webdav" || from.type === "git") update(from)({ busy: false, error: kind });
        else set({ setup: { type: "create", target, password, busy: false, error: kind } });
      }
    };
    const enable = async (target: SyncTargetConfig, passphrase: string, password: string | null, step: SyncSetup) => {
      try {
        await api.enableSync(target, passphrase, password);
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
      git: null,

      watch: createSnapshotWatch(api.watchSync, adopt, adopt),

      startSetup() {
        if (get().setup.type !== "idle") return;
        set({ setup: { type: "choose" } });
        void api.gitAvailable().catch(() => false).then((git) => set({ git }));
      },

      async chooseFolder() {
        const step = get().setup;
        if (step.type !== "choose") return;
        const path = await api.pickFolder();
        if (!path || get().setup !== step) return;
        await open({ kind: "folder", path }, null, step);
      },

      chooseWebDav() {
        if (get().setup.type === "choose") set({ setup: { type: "webdav", busy: false, error: null } });
      },

      async openWebDav(url, username, password) {
        const step = get().setup;
        if (step.type !== "webdav" || step.busy) return;
        const problem = webDavUrlProblem(url);
        if (problem) {
          set({ setup: { ...step, error: problem } });
          return;
        }
        const busy = { ...step, busy: true, error: null };
        set({ setup: busy });
        const target: SyncTargetConfig = { kind: "webdav", url: url.trim(), username: username.trim() };
        await open(target, password || null, busy);
      },

      chooseGit() {
        if (get().setup.type === "choose" && get().git) set({ setup: { type: "git", busy: false, error: null } });
      },

      async openGit(url, branch) {
        const step = get().setup;
        if (step.type !== "git" || step.busy) return;
        const name = branch.trim() || defaultGitBranch;
        const problem = gitUrlProblem(url) ?? (isBranchName(name) ? null : "invalidBranch");
        if (problem) {
          set({ setup: { ...step, error: problem } });
          return;
        }
        const busy = { ...step, busy: true, error: null };
        set({ setup: busy });
        await open({ kind: "git", url: url.trim(), branch: name }, null, busy);
      },

      async join(passphrase) {
        const step = get().setup;
        if (step.type !== "join" || step.busy) return;
        const busy = { ...step, busy: true, error: null };
        set({ setup: busy });
        try {
          const { preview } = await api.previewSyncTarget(step.target, passphrase, step.password);
          if (get().setup !== busy) return;
          const { target, password } = step;
          if (!preview) {
            // The file went away meanwhile: start one with this passphrase.
            set({ setup: { type: "create", target, password, busy: false, error: null } });
            return;
          }
          set({ setup: { type: "confirm", target, password, passphrase, preview, busy: false, error: null } });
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
        return enable(step.target, passphrase, step.password, busy);
      },

      async confirm() {
        const step = get().setup;
        if (step.type !== "confirm" || step.busy) return false;
        const busy = { ...step, busy: true, error: null };
        set({ setup: busy });
        return enable(step.target, step.passphrase, step.password, busy);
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

      startPassword() {
        if (get().setup.type === "idle") set({ setup: { type: "password", busy: false, error: null } });
      },

      async setPassword(password) {
        const step = get().setup;
        if (step.type !== "password" || step.busy) return false;
        const busy = { ...step, busy: true, error: null };
        set({ setup: busy });
        try {
          await api.setSyncPassword(password);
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

/**
 * Why `url` cannot be a WebDAV target (`invalidUrl`), or `null`: it must be an http or https URL with a
 * host and no user name or password in it (those have their own fields; the password goes to the
 * keychain).
 */
export function webDavUrlProblem(url: string): "invalidUrl" | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return "invalidUrl";
  }
  const plain = (parsed.protocol === "http:" || parsed.protocol === "https:")
    && parsed.hostname !== "" && parsed.username === "" && parsed.password === "";
  return plain ? null : "invalidUrl";
}

/** The branch a git target uses when none is typed (`DEFAULT_BRANCH` in the core). */
export const defaultGitBranch = "main";

/**
 * Why `url` cannot be a git repository (`invalidGitUrl`), or `null`. Anything `git` itself takes (an SSH,
 * HTTPS or file URL, `user@host:path`, a local path) is accepted; `git` checks the rest. One that would
 * read as an option, or holds control characters, is refused.
 */
export function gitUrlProblem(url: string): "invalidGitUrl" | null {
  const trimmed = url.trim();
  // eslint-disable-next-line no-control-regex
  return trimmed === "" || trimmed.startsWith("-") || /[\u0000-\u001f\u007f]/.test(trimmed) ? "invalidGitUrl" : null;
}

/** Whether `name` is a branch name the core takes (`is_branch_name` in `sync/target/git.rs`). */
function isBranchName(name: string): boolean {
  return name !== "" && name !== "@" && !/^[-/.]/.test(name) && !/[/.]$/.test(name) && !name.endsWith(".lock")
    && !/\.\.|\/\/|@\{|\/\./.test(name)
    // eslint-disable-next-line no-control-regex
    && !/[\u0000-\u0020\u007f~^:?*[\\]/.test(name);
}

/** Whether a WebDAV password would travel unencrypted to `url`. */
export function sendsPasswordInClear(url: string): boolean {
  return url.trim().toLowerCase().startsWith("http://");
}

/** What the user sees of a target: its folder, its address, or a repository with its branch. */
export function targetLabel(target: SyncTargetConfig): string {
  switch (target.kind) {
    case "folder": return target.path;
    case "webdav": return target.url;
    case "git": return `${target.url} (${target.branch})`;
  }
}

/** One toast, in the Window the user is looking at. */
function notifyFailure(kind: string) {
  if (!document.hasFocus()) return;
  const target = syncStore.getState().status?.target?.kind;
  showToast((t) => t("sync.notice", { reason: t(syncFailureKey(kind, target)) }));
}

/** Failure kinds a git target words its own way (it signs in with the user's own git setup). */
const gitFailures = ["unauthorized", "notFound", "unavailable", "certificate"];

/** The copy of a failure kind, for a target of `targetKind` when known. */
export function syncFailureKey(kind: string, targetKind?: SyncTargetConfig["kind"]) {
  if (targetKind === "git" && gitFailures.includes(kind)) return `sync.errors.git.${kind}` as "sync.errors.git.unauthorized";
  const known = [
    "conflict", "unauthorized", "certificate", "notFound", "unavailable", "unreachable", "io",
    "wrongPassphrase", "damaged", "passphraseTooShort", "local", "busy", "tooShort", "mismatch", "invalidUrl",
    "invalidGitUrl", "invalidBranch",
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
  setSyncPassword: ipc.setSyncPassword,
  gitAvailable: ipc.gitAvailable,
}, notifyFailure);

export function useSync<T>(selector: (state: SyncState) => T): T {
  return useStore(syncStore, selector);
}
