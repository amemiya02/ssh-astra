import { describe, expect, it, vi } from "vitest";
import { createFileCompareStore, loadComparison, sameFile, type CompareFile } from "./file-compare";
import { maxPreviewSize } from "./filePreview";

const text = (value: string) => new TextEncoder().encode(value);

function file(name: string, contents: Uint8Array | Error, size: number | null = null, source: object = {}): CompareFile {
  return {
    place: { kind: "local" },
    path: `/srv/${name}`,
    name,
    size,
    source,
    read: vi.fn(() => (contents instanceof Error ? Promise.reject(contents) : Promise.resolve(contents))),
  };
}

describe("loadComparison", () => {
  it("reads both files and compares their text", async () => {
    const result = await loadComparison(file("a.conf", text("x\ny\n")), file("b.conf", text("x\nz\n")));
    expect(result.state).toBe("ready");
    if (result.state !== "ready") return;
    expect(result.comparison).toMatchObject({ added: 1, removed: 1 });
  });

  it("refuses a file over the size limit without reading either", async () => {
    const left = file("a.log", text(""), maxPreviewSize + 1);
    const right = file("b.log", text(""));
    expect(await loadComparison(left, right)).toEqual({ state: "tooLarge", side: "left" });
    expect(left.read).not.toHaveBeenCalled();
    expect(right.read).not.toHaveBeenCalled();
  });

  it("refuses a file the read finds too large (a link to a big file)", async () => {
    const tooLarge = Object.assign(new Error("too large"), { kind: "tooLarge", message: "too large" });
    expect(await loadComparison(file("a", text("x")), file("b", tooLarge))).toEqual({ state: "tooLarge", side: "right" });
  });

  it("refuses a binary file", async () => {
    expect(await loadComparison(file("a", text("x")), file("b.bin", new Uint8Array([1, 0, 2]))))
      .toEqual({ state: "binary", side: "right" });
  });

  it("reports which file could not be read", async () => {
    const denied = { kind: "permissionDenied", message: "denied" };
    const result = await loadComparison(file("a", Object.assign(new Error(), denied)), file("b", text("x")));
    expect(result).toEqual({ state: "failed", side: "left", error: expect.objectContaining(denied) });
  });
});

describe("the comparison store", () => {
  it("compares a marked file with another one", () => {
    const store = createFileCompareStore();
    const marked = file("a", text(""));
    const other = file("b", text(""));
    store.getState().mark(marked);
    expect(store.getState().marked).toBe(marked);
    store.getState().compare(marked, other);
    expect(store.getState().shown).toEqual({ left: marked, right: other });
    store.getState().swap();
    expect(store.getState().shown).toEqual({ left: other, right: marked });
    store.getState().close();
    expect(store.getState().shown).toBeNull();
  });

  it("knows the same file in the same panel", () => {
    const panel = {};
    expect(sameFile(file("a", text(""), null, panel), file("a", text(""), null, panel))).toBe(true);
    expect(sameFile(file("a", text(""), null, panel), file("a", text(""), null, {}))).toBe(false);
    expect(sameFile(file("a", text(""), null, panel), file("b", text(""), null, panel))).toBe(false);
  });
});
