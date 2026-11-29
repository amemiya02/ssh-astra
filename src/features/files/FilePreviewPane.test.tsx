import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { startI18n } from "@/i18n";
import { openExternalUrl } from "@/lib/ipc/system";
import { createFileBrowserStore, type FilesApi } from "./fileBrowserStore";
import type { FilePreview } from "./filePreview";
import { FilePreviewPane } from "./FilePreviewPane";
import { openPdf, type PdfDocument } from "./pdf-document";

vi.mock("@/lib/ipc/system", async (original) => ({
  ...(await original<typeof import("@/lib/ipc/system")>()),
  openExternalUrl: vi.fn(() => Promise.resolve()),
}));

vi.mock("./pdf-document", () => ({ openPdf: vi.fn() }));

let root: Root | null = null;
let container: HTMLDivElement;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  vi.clearAllMocks();
});

function show(preview: FilePreview) {
  const store = createFileBrowserStore({} as FilesApi, "host-1");
  store.setState({ preview });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<TooltipProvider><FilePreviewPane store={store} hostName="web" /></TooltipProvider>));
  return container.querySelector<HTMLElement>('section[aria-label="File preview"]')!;
}

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
const button = (pane: HTMLElement, label: string) => pane.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

describe("Markdown preview", () => {
  const markdown = (text: string) => show({ state: "markdown", path: "/srv/README.md", name: "README.md", text });

  it("renders the text as formatted Markdown", () => {
    const pane = markdown("# Install\n\nRun **make** first.\n\n- one\n- two\n");
    expect(pane.querySelector("h1")?.textContent).toBe("Install");
    expect(pane.querySelector("strong")?.textContent).toBe("make");
    expect(pane.querySelectorAll("li")).toHaveLength(2);
  });

  it("runs no script and loads nothing remote: raw HTML and images are dropped", () => {
    const pane = markdown([
      "<script>window.ran = true</script>",
      '<img src="https://tracker.example/pixel.png" onerror="window.ran = true">',
      '<iframe src="https://evil.example/"></iframe>',
      "![Build status](https://ci.example/badge.svg)",
      '<a href="https://evil.example/" onclick="window.ran = true">raw link</a>',
      "",
    ].join("\n\n"));
    expect(pane.querySelector("script, img, iframe, object, embed, link, style, [onerror], [onclick], [src]")).toBeNull();
    expect((window as { ran?: boolean }).ran).toBeUndefined();
    expect(pane.textContent).not.toContain("Build status");
    expect(pane.textContent).not.toContain("ci.example");
  });

  it("opens web links through the app's external link rules and leaves other links as text", () => {
    const pane = markdown("[site](https://example.com/docs) [run](javascript:alert(1)) [file](docs/setup.md)");
    const links = pane.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]!.textContent).toBe("site");
    act(() => links[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
    expect(openExternalUrl).toHaveBeenCalledWith("https://example.com/docs");
    expect(pane.textContent).toContain("run");
    expect(pane.textContent).toContain("file");
  });
});

describe("PDF preview", () => {
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
  const pdf = () => show({ state: "pdf", path: "/srv/manual.pdf", name: "manual.pdf", bytes });

  function fakeDocument(pages: number, renderPage = vi.fn<PdfDocument["renderPage"]>(() => Promise.resolve())): PdfDocument {
    return { pages, renderPage, destroy: vi.fn() };
  }

  it("says it is loading until the document opens, then draws one page at a time", async () => {
    let open: (document: PdfDocument) => void = () => {};
    vi.mocked(openPdf).mockReturnValue(new Promise((resolve) => { open = resolve; }));
    const pane = pdf();
    await settle();
    expect(openPdf).toHaveBeenCalledWith(bytes);
    expect(pane.textContent).toContain("Loading preview…");

    const document = fakeDocument(3);
    await act(async () => open(document));
    await settle();
    expect(pane.textContent).toContain("Page 1 of 3");
    expect(document.renderPage).toHaveBeenLastCalledWith(1, pane.querySelector("canvas"), expect.any(Number), expect.any(AbortSignal));
    expect(button(pane, "Previous page").disabled).toBe(true);

    await act(async () => button(pane, "Next page").click());
    await settle();
    expect(pane.textContent).toContain("Page 2 of 3");
    expect(document.renderPage).toHaveBeenLastCalledWith(2, pane.querySelector("canvas"), expect.any(Number), expect.any(AbortSignal));
    const [, , , first] = vi.mocked(document.renderPage).mock.calls[0]!;
    expect(first.aborted).toBe(true);

    act(() => root!.unmount());
    root = null;
    expect(document.destroy).toHaveBeenCalled();
  });

  it("says the file cannot be shown when it does not open as a PDF", async () => {
    vi.mocked(openPdf).mockRejectedValue(new Error("Invalid PDF structure"));
    const pane = pdf();
    await settle();
    expect(pane.textContent).toContain("This PDF cannot be shown.");
    expect(pane.querySelector("canvas")).toBeNull();
  });

  it("says the file cannot be shown when a page fails to draw", async () => {
    const document = fakeDocument(2, vi.fn(() => Promise.reject(new Error("bad page"))));
    vi.mocked(openPdf).mockResolvedValue(document);
    const pane = pdf();
    await settle();
    await settle();
    expect(pane.textContent).toContain("This PDF cannot be shown.");
    act(() => root!.unmount());
    root = null;
    expect(document.destroy).toHaveBeenCalled();
  });
});
