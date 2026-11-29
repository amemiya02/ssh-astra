import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import { startI18n } from "@/i18n";
import { setSetting } from "@/lib/storage";
import { fileCompare, type CompareFile, type ComparePlace } from "./file-compare";
import { FileCompareDialog } from "./FileCompareDialog";
import { maxPreviewSize } from "./filePreview";

let root: Root | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  startI18n();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  fileCompare.setState({ marked: null, shown: null });
  setSetting(privacyModeSetting, false);
  document.body.innerHTML = "";
});

const host: ComparePlace = { kind: "host", host: { name: "web-1", address: "10.0.0.5" } };

function file(path: string, contents: string | Uint8Array, place: ComparePlace = host, size: number | null = null): CompareFile {
  const bytes = typeof contents === "string" ? new TextEncoder().encode(contents) : contents;
  return { place, path, name: path.split("/").at(-1)!, size, source: {}, read: vi.fn(() => Promise.resolve(bytes)) };
}

async function show(left: CompareFile, right: CompareFile) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<TooltipProvider><FileCompareDialog /></TooltipProvider>));
  await act(async () => fileCompare.getState().compare(left, right));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  return () => document.querySelector<HTMLElement>('[role="dialog"]');
}

const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")]
  .find((candidate) => candidate.textContent === label || candidate.getAttribute("aria-label") === label);
const lines = () => [...document.querySelectorAll<HTMLElement>("[data-diff-line]")]
  .map((row) => row.textContent);

describe("FileCompareDialog", () => {
  it("shows both files and their differing lines, folding long unchanged runs", async () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    const after = before.map((line, i) => (i === 14 ? "line 15 changed" : line));
    const dialog = await show(
      file("/etc/app.conf", `${before.join("\n")}\n`, { kind: "local" }),
      file("/srv/app.conf", `${after.join("\n")}\n`),
    );
    expect(dialog()?.textContent).toContain("This computer");
    expect(dialog()?.textContent).toContain("/etc/app.conf");
    expect(dialog()?.textContent).toContain("web-1");
    expect(dialog()?.textContent).toContain("1 added · 1 removed");
    expect(lines()).toEqual([
      "1212 line 12", "1313 line 13", "1414 line 14", "15−line 15", "15+line 15 changed",
      "1616 line 16", "1717 line 17", "1818 line 18",
    ]);
    expect(button("Show 2 unchanged lines")).toBeDefined();
    await act(async () => button("Show 11 unchanged lines")!.click());
    expect(lines()[0]).toBe("11 line 1");
  });

  it("says the files are identical", async () => {
    const dialog = await show(file("/a", "same\n"), file("/b", "same\n"));
    expect(dialog()?.textContent).toContain("The files are identical.");
    expect(lines()).toEqual([]);
  });

  it("refuses a file too large or binary, by name", async () => {
    let dialog = await show(file("/big.log", "", host, maxPreviewSize + 1), file("/b", "x"));
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe("“big.log” is over 10 MiB, too large to compare.");
    act(() => root?.unmount());

    dialog = await show(file("/a", "x"), file("/image.png", new Uint8Array([0x89, 0x50, 0, 0])));
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe("“image.png” is not a text file, so it cannot be compared.");
  });

  it("notes line endings that differ, and swaps sides", async () => {
    const dialog = await show(file("/win.txt", "a\r\nb\r\n"), file("/unix.txt", "a\nc"));
    expect(dialog()?.textContent).toContain("Line breaks differ (CRLF and LF)");
    expect(dialog()?.textContent).toContain("“unix.txt” has no line break at the end.");
    expect(lines()).toEqual(["11 a", "2−b", "2+c"]);
    await act(async () => button("Swap sides")!.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(lines()).toEqual(["11 a", "2−c", "2+b"]);
  });

  it("names the Host by its stand-in in privacy mode", async () => {
    setSetting(privacyModeSetting, true);
    const dialog = await show(file("/a", "x"), file("/b", "y", { kind: "host", host: { name: "10.0.0.5" } }));
    expect(dialog()?.textContent).not.toContain("10.0.0.5");
  });

  it("closes", async () => {
    const dialog = await show(file("/a", "x"), file("/b", "y"));
    await act(async () => button("Close")!.click());
    expect(fileCompare.getState().shown).toBeNull();
    expect(dialog()).toBeNull();
  });
});
