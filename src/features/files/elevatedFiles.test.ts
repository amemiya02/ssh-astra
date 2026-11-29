import { describe, expect, it, vi } from "vitest";
import type { ConnectPrompt, PromptAnswer } from "@/lib/ipc/connect";
import type { FileEntry, Listing } from "@/lib/ipc/files";
import { createFileBrowserStore, followConnection, type FilesApi } from "./fileBrowserStore";

const entry = (name: string, kind: FileEntry["kind"] = "file"): FileEntry => ({
  name, kind, size: 1, modified: null, permissions: 0o644, linkTarget: null,
});

const tree: Record<string, FileEntry[]> = {
  "/root": [entry("secret.txt"), entry("conf", "dir")],
  "/root/conf": [],
};

const sudoPrompt: ConnectPrompt = { type: "sudoPassword", id: 1, host: "web", user: "ops", askedFor: "ops", retry: false };

function api(overrides: Partial<FilesApi> = {}): FilesApi {
  return {
    openFiles: vi.fn(() => Promise.resolve(7)),
    openElevatedFiles: vi.fn(async (_host: string, ask: (prompt: ConnectPrompt) => Promise<PromptAnswer>) => {
      const answer = await ask(sudoPrompt);
      if (answer.type !== "password" || answer.password === null) throw { kind: "cancelled", message: "cancelled" };
      return 9;
    }),
    listFiles: vi.fn((_id: number, path: string): Promise<Listing> => {
      const resolved = path === "" ? "/root" : path;
      return Promise.resolve({ path: resolved, entries: tree[resolved] ?? [] });
    }),
    closeFiles: vi.fn(() => Promise.resolve()),
    createDir: vi.fn(() => Promise.resolve()),
    createEmptyFile: vi.fn(() => Promise.resolve()),
    renameFile: vi.fn(() => Promise.resolve()),
    countFiles: vi.fn(() => Promise.resolve(1)),
    deleteFiles: vi.fn(() => Promise.resolve()),
    chmodFile: vi.fn(() => Promise.resolve()),
    folderSize: vi.fn(() => Promise.resolve(0)),
    searchNames: vi.fn(() => Promise.resolve(null)),
    compressFiles: vi.fn(() => Promise.resolve()),
    extractArchive: vi.fn(() => Promise.resolve()),
    openRemoteEdit: vi.fn(() => Promise.resolve(42)),
    retryRemoteEdit: vi.fn(() => Promise.resolve()),
    closeRemoteEdit: vi.fn(() => Promise.resolve()),
    overwriteRemoteEdit: vi.fn(() => Promise.resolve()),
    openRemoteEditConflictCopy: vi.fn(() => Promise.resolve(43)),
    ...overrides,
  };
}

const store = (files: FilesApi, elevated = true) =>
  createFileBrowserStore(files, "web", null, undefined, undefined, undefined, undefined, () => elevated);

/** Connects, answering sudo's question with `password` (`null`: cancel) once it is asked. */
async function connectAnswering(panel: ReturnType<typeof store>, password: string | null) {
  const opened = panel.getState().connect();
  await vi.waitFor(() => expect(panel.getState().sudoPrompt).toEqual(sudoPrompt));
  panel.getState().answerSudoPrompt({ type: "password", password });
  await opened;
}

describe("Elevated file access in the File panel", () => {
  it("opens under sudo when the Host asks for it, asking the password in the panel", async () => {
    const files = api();
    const panel = store(files);
    await connectAnswering(panel, "secret");
    expect(files.openElevatedFiles).toHaveBeenCalledWith("web", expect.any(Function));
    expect(files.openFiles).not.toHaveBeenCalled();
    expect(panel.getState()).toMatchObject({ phase: "open", elevatedFs: 9, sudoPrompt: null, path: "/root" });
  });

  it("opens an ordinary session for a Host without it", async () => {
    const files = api();
    const panel = store(files, false);
    await panel.getState().connect();
    expect(files.openElevatedFiles).not.toHaveBeenCalled();
    expect(panel.getState()).toMatchObject({ phase: "open", elevatedFs: null });
  });

  it("stays closed after a failed elevation until Retry or Open as user, never falling back by itself", async () => {
    const files = api({
      openElevatedFiles: vi.fn(() => Promise.reject({ kind: "sudoPasswordIncorrect", message: "wrong" })),
    });
    const panel = store(files);
    await panel.getState().connect();
    expect(panel.getState()).toMatchObject({ phase: "closed", elevationFailed: true, error: { kind: "sudoPasswordIncorrect" } });
    followConnection(panel, "connected", true);
    expect(files.openElevatedFiles).toHaveBeenCalledTimes(1);
    expect(files.openFiles).not.toHaveBeenCalled();

    await panel.getState().retryElevation();
    expect(files.openElevatedFiles).toHaveBeenCalledTimes(2);

    await panel.getState().openAsUser();
    expect(panel.getState()).toMatchObject({ phase: "open", elevatedFs: null, elevationFailed: false });
    // As the user until the panel closes, also after the Connection comes back.
    panel.getState().disconnect();
    await panel.getState().connect();
    expect(files.openElevatedFiles).toHaveBeenCalledTimes(2);
    expect(files.openFiles).toHaveBeenCalledTimes(2);
  });

  it("asks again after a cancelled question only when the user retries", async () => {
    const files = api();
    const panel = store(files);
    await connectAnswering(panel, null);
    expect(panel.getState()).toMatchObject({ phase: "closed", elevationFailed: true, error: { kind: "cancelled" } });
    const retried = panel.getState().retryElevation();
    await vi.waitFor(() => expect(panel.getState().sudoPrompt).not.toBeNull());
    panel.getState().answerSudoPrompt({ type: "password", password: "secret" });
    await retried;
    expect(panel.getState().elevatedFs).toBe(9);
  });

  it("edits a file through the elevated session", async () => {
    const files = api();
    const panel = store(files);
    await connectAnswering(panel, "secret");
    await panel.getState().open(entry("secret.txt"));
    expect(files.openRemoteEdit).toHaveBeenCalledWith("web", "/root/secret.txt", expect.any(Function),
      expect.objectContaining({ elevatedFs: 9 }));
    expect(panel.getState().edits).toMatchObject([{ path: "/root/secret.txt", elevated: true }]);
  });

  it("asks before moving entries as root, and moves nothing when the answer is no", async () => {
    const files = api();
    const panel = store(files);
    await connectAnswering(panel, "secret");

    const dropped = panel.getState().dropIntoFolder({ directory: "/root", names: ["secret.txt"] }, "conf");
    expect(panel.getState().moveQuestion).toEqual({ names: ["secret.txt"], destination: "/root/conf" });
    expect(files.renameFile).not.toHaveBeenCalled();
    await panel.getState().answerMoveQuestion(false);
    expect(await dropped).toEqual([]);
    expect(files.renameFile).not.toHaveBeenCalled();

    const again = panel.getState().dropIntoFolder({ directory: "/root", names: ["secret.txt"] }, "conf");
    await panel.getState().answerMoveQuestion(true);
    await again;
    expect(files.renameFile).toHaveBeenCalledWith(9, "/root/secret.txt", "/root/conf/secret.txt");
    expect(panel.getState().moveQuestion).toBeNull();
  });
});
