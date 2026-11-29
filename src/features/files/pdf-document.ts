import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

// The worker is a file of the app itself, so the CSP's `'self'` covers it.
GlobalWorkerOptions.workerSrc = workerUrl;

/** No page is drawn with more pixels than this (a 4096 × 4096 canvas). */
const maxCanvasPixels = 4096 * 4096;
/** Images inside the PDF larger than this many pixels are not decoded. */
const maxImagePixels = 8192 * 8192;

/** An opened PDF, drawn one page at a time into a canvas. */
export interface PdfDocument {
  pages: number;
  /**
   * Draws page `page` (from 1) into `canvas`, sharp at `width` CSS pixels wide. Resolves once
   * drawn; aborting `signal` stops the drawing and the promise then never settles.
   */
  renderPage(page: number, canvas: HTMLCanvasElement, width: number, signal: AbortSignal): Promise<void>;
  /** Frees the document and its worker. */
  destroy(): void;
}

/**
 * Opens PDF bytes from a Host for drawing. They are untrusted, so nothing beyond the page
 * images comes of them: no scripts, forms, links or annotations are drawn as live elements,
 * nothing is fetched (no CMaps, fonts or wasm from anywhere; fonts a file leaves out fall back
 * to system fonts), and huge images are skipped.
 */
export async function openPdf(bytes: Uint8Array): Promise<PdfDocument> {
  const task = getDocument({
    // A copy: the worker takes the buffer it is given, and the preview keeps its bytes.
    data: bytes.slice(),
    useWasm: false,
    useWorkerFetch: false,
    enableXfa: false,
    maxImageSize: maxImagePixels,
    stopAtErrors: false,
  });
  let document: PDFDocumentProxy;
  try {
    document = await task.promise;
  } catch (error) {
    void task.destroy();
    throw error;
  }
  return {
    pages: document.numPages,
    async renderPage(number, canvas, width, signal) {
      const page = await document.getPage(number);
      if (signal.aborted) return new Promise<void>(() => {});
      const natural = page.getViewport({ scale: 1 });
      const scale = Math.min(
        (width * (window.devicePixelRatio || 1)) / natural.width,
        Math.sqrt(maxCanvasPixels / (natural.width * natural.height)),
      );
      const viewport = page.getViewport({ scale: Math.max(scale, 0.1) });
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const render = page.render({ canvas, viewport });
      const stop = () => render.cancel();
      signal.addEventListener("abort", stop, { once: true });
      try {
        await render.promise;
      } catch (error) {
        if (signal.aborted) return new Promise<void>(() => {});
        throw error;
      } finally {
        signal.removeEventListener("abort", stop);
        page.cleanup();
      }
    },
    destroy() {
      void task.destroy();
    },
  };
}
