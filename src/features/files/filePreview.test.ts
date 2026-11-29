import { describe, expect, it, vi } from "vitest";
import type { FileEntry, Listing } from "@/lib/ipc/files";
import { createFileBrowserStore, type FilesApi } from "./fileBrowserStore";
import { looksBinary, maxPreviewSize } from "./filePreview";

const file = (name: string, size = 5, kind: FileEntry["kind"] = "file"): FileEntry => ({
  name, kind, size, modified: 1, permissions: 0o644, linkTarget: null,
});

const encode = (text: string) => new TextEncoder().encode(text);

/** A Host whose home holds these entries; `contents` are the files' bytes. */
function fakeApi(contents: Record<string, Uint8Array | Error>, entries: FileEntry[], overrides: Partial<FilesApi> = {}): FilesApi {
  return {
    openFiles: vi.fn(() => Promise.resolve(7)),
    listFiles: vi.fn((): Promise<Listing> => Promise.resolve({ path: "/home/me", entries })),
    closeFiles: vi.fn(() => Promise.resolve()),
    readFile: vi.fn((_id: number, path: string) => {
      const data = contents[path];
      if (data === undefined) return Promise.reject({ kind: "notFound", message: path, details: { path } });
      if (data instanceof Error) return Promise.reject({ kind: "permissionDenied", message: data.message, details: { path } });
      return Promise.resolve(data);
    }),
    openRemoteEdit: vi.fn(() => Promise.resolve(1)),
    retryRemoteEdit: vi.fn(() => Promise.resolve()),
    closeRemoteEdit: vi.fn(() => Promise.resolve()),
    overwriteRemoteEdit: vi.fn(() => Promise.resolve()),
    openRemoteEditConflictCopy: vi.fn(() => Promise.resolve(2)),
    createDir: vi.fn(() => Promise.resolve()),
    createEmptyFile: vi.fn(() => Promise.resolve()),
    renameFile: vi.fn(() => Promise.resolve()),
    countFiles: vi.fn(() => Promise.resolve(0)),
    deleteFiles: vi.fn(() => Promise.resolve()),
    chmodFile: vi.fn(() => Promise.resolve()),
    folderSize: vi.fn(() => Promise.resolve(0)),
    searchNames: vi.fn(() => Promise.resolve(null)),
    compressFiles: vi.fn(() => Promise.resolve()),
    extractArchive: vi.fn(() => Promise.resolve()),
    ...overrides,
  };
}

async function panel(contents: Record<string, Uint8Array | Error>, entries: FileEntry[], overrides?: Partial<FilesApi>) {
  const api = fakeApi(contents, entries, overrides);
  const store = createFileBrowserStore(api, "host-1");
  await store.getState().connect();
  return { api, store };
}

/** Lets the preview's read settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("File panel preview", () => {
  it("shows the selected text file once the preview is open, and nothing is read while it is closed", async () => {
    const { api, store } = await panel({ "/home/me/notes.txt": encode("hello") }, [file("notes.txt")]);
    store.getState().select("notes.txt", "only", ["notes.txt"]);
    await settle();
    expect(api.readFile).not.toHaveBeenCalled();
    expect(store.getState().preview).toBeNull();

    store.getState().togglePreview();
    expect(store.getState().previewOpen).toBe(true);
    expect(store.getState().preview).toEqual({ state: "loading", path: "/home/me/notes.txt", name: "notes.txt" });
    await settle();
    expect(api.readFile).toHaveBeenCalledWith(7, "/home/me/notes.txt");
    expect(store.getState().preview).toEqual({ state: "text", path: "/home/me/notes.txt", name: "notes.txt", text: "hello" });

    store.getState().togglePreview();
    expect(store.getState().previewOpen).toBe(false);
    expect(store.getState().preview).toBeNull();
  });

  it("switches with the selection, and a read that finishes after the switch is not shown", async () => {
    let finishFirst: (bytes: Uint8Array) => void = () => {};
    const { store } = await panel({ "/home/me/b.txt": encode("second") }, [file("a.txt"), file("b.txt"), file("src", 0, "dir")], {
      readFile: vi.fn((_id: number, path: string) => path === "/home/me/a.txt"
        ? new Promise<Uint8Array>((resolve) => { finishFirst = resolve; })
        : Promise.resolve(encode("second"))),
    });
    const order = ["a.txt", "b.txt", "src"];
    store.getState().togglePreview();
    store.getState().select("a.txt", "only", order);
    expect(store.getState().preview?.state).toBe("loading");

    store.getState().select("b.txt", "only", order);
    await settle();
    finishFirst(encode("first"));
    await settle();
    expect(store.getState().preview).toEqual({ state: "text", path: "/home/me/b.txt", name: "b.txt", text: "second" });

    store.getState().select("src", "only", order);
    expect(store.getState().preview).toBeNull();
    store.getState().select("a.txt", "only", order);
    store.getState().select("b.txt", "toggle", order);
    expect(store.getState().preview).toBeNull();
  });

  it("shows why a file could not be read", async () => {
    const { store } = await panel({ "/home/me/secret.txt": new Error("denied") }, [file("secret.txt")]);
    store.getState().togglePreview();
    store.getState().select("secret.txt", "only", ["secret.txt"]);
    await settle();
    expect(store.getState().preview).toEqual({
      state: "failed", path: "/home/me/secret.txt", name: "secret.txt",
      error: { kind: "permissionDenied", message: "denied", details: { path: "/home/me/secret.txt" } },
    });
  });

  it("never shows a binary file as text, but shows images", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]);
    const { store } = await panel(
      { "/home/me/a.out": new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 1]), "/home/me/logo.PNG": png },
      [file("a.out"), file("logo.PNG")],
    );
    store.getState().togglePreview();
    store.getState().select("a.out", "only", []);
    await settle();
    expect(store.getState().preview).toEqual({ state: "binary", path: "/home/me/a.out", name: "a.out" });

    store.getState().select("logo.PNG", "only", []);
    await settle();
    expect(store.getState().preview).toEqual({ state: "image", path: "/home/me/logo.PNG", name: "logo.PNG", type: "image/png", bytes: png });
  });

  it("loads a Markdown file as text to render, and says why one could not be read", async () => {
    const { store } = await panel(
      { "/home/me/README.md": encode("# Title\n"), "/home/me/locked.markdown": new Error("denied") },
      [file("README.md"), file("locked.markdown")],
    );
    store.getState().togglePreview();
    store.getState().select("README.md", "only", []);
    expect(store.getState().preview).toEqual({ state: "loading", path: "/home/me/README.md", name: "README.md" });
    await settle();
    expect(store.getState().preview).toEqual({ state: "markdown", path: "/home/me/README.md", name: "README.md", text: "# Title\n" });

    store.getState().select("locked.markdown", "only", []);
    await settle();
    expect(store.getState().preview).toMatchObject({ state: "failed", path: "/home/me/locked.markdown", error: { kind: "permissionDenied" } });
  });

  it("loads a PDF's bytes to render, though they hold NUL bytes, and says why one could not be read", async () => {
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0, 0xff]);
    const { store } = await panel(
      { "/home/me/manual.PDF": pdf, "/home/me/locked.pdf": new Error("denied") },
      [file("manual.PDF"), file("locked.pdf")],
    );
    store.getState().togglePreview();
    store.getState().select("manual.PDF", "only", []);
    expect(store.getState().preview?.state).toBe("loading");
    await settle();
    expect(store.getState().preview).toEqual({ state: "pdf", path: "/home/me/manual.PDF", name: "manual.PDF", bytes: pdf });

    store.getState().select("locked.pdf", "only", []);
    await settle();
    expect(store.getState().preview).toMatchObject({ state: "failed", path: "/home/me/locked.pdf", error: { kind: "permissionDenied" } });
  });

  it("shows a Markdown file with NUL bytes as binary, and reads no Markdown or PDF over the size limit", async () => {
    const { api, store } = await panel(
      { "/home/me/odd.md": new Uint8Array([0x23, 0, 0x41]) },
      [file("odd.md"), file("big.md", maxPreviewSize + 1), file("big.pdf", maxPreviewSize + 1)],
    );
    store.getState().togglePreview();
    store.getState().select("odd.md", "only", []);
    await settle();
    expect(store.getState().preview).toEqual({ state: "binary", path: "/home/me/odd.md", name: "odd.md" });

    for (const name of ["big.md", "big.pdf"]) {
      store.getState().select(name, "only", []);
      await settle();
      expect(store.getState().preview).toEqual({ state: "tooLarge", path: `/home/me/${name}`, name });
    }
    expect(api.readFile).toHaveBeenCalledTimes(1);
  });

  it("does not read a file over the size limit, and says a link's too-large target is too large", async () => {
    const { api, store } = await panel({}, [file("huge.log", maxPreviewSize + 1), { ...file("big-link", 9, "symlink"), linkTarget: "file" }], {
      readFile: vi.fn(() => Promise.reject({ kind: "tooLarge", message: "too large" })),
    });
    store.getState().togglePreview();
    store.getState().select("huge.log", "only", []);
    await settle();
    expect(api.readFile).not.toHaveBeenCalled();
    expect(store.getState().preview).toEqual({ state: "tooLarge", path: "/home/me/huge.log", name: "huge.log" });

    store.getState().select("big-link", "only", []);
    await settle();
    expect(store.getState().preview).toEqual({ state: "tooLarge", path: "/home/me/big-link", name: "big-link" });
  });

  it("reads the file again once a refresh shows it changed, and clears on a Connection drop", async () => {
    const entries = [file("notes.txt")];
    const { api, store } = await panel({ "/home/me/notes.txt": encode("v1") }, entries, {
      listFiles: vi.fn(() => Promise.resolve({ path: "/home/me", entries: entries.map((e) => ({ ...e })) })),
    });
    store.getState().togglePreview();
    store.getState().select("notes.txt", "only", []);
    await settle();
    await store.getState().refresh();
    await settle();
    expect(api.readFile).toHaveBeenCalledTimes(1);

    entries[0] = { ...file("notes.txt"), modified: 2 };
    await store.getState().refresh();
    await settle();
    expect(api.readFile).toHaveBeenCalledTimes(2);

    store.getState().disconnect();
    expect(store.getState().preview).toBeNull();
    expect(store.getState().previewOpen).toBe(true);
  });

  it("cannot open without a way to read files", async () => {
    const { store } = await panel({}, [file("notes.txt")], { readFile: undefined });
    expect(store.getState().canPreview).toBe(false);
    store.getState().togglePreview();
    expect(store.getState().previewOpen).toBe(false);
  });
});

describe("looksBinary", () => {
  it("is true only for a NUL byte in the first 8 KiB", () => {
    expect(looksBinary(encode("plain text\n"))).toBe(false);
    expect(looksBinary(encode("ünïcödé ✓"))).toBe(false);
    expect(looksBinary(new Uint8Array([65, 0, 66]))).toBe(true);
    const late = new Uint8Array(8 * 1024 + 1).fill(65);
    late[8 * 1024] = 0;
    expect(looksBinary(late)).toBe(false);
  });
});
