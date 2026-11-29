import { ChevronLeft, ChevronRight, LoaderCircle } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { IconButton } from "@/components/IconButton";
import { SafeMarkdown } from "@/components/SafeMarkdown";
import { cn } from "@/lib/utils";
import type { FileBrowserStore } from "./fileBrowsers";
import { errorText } from "./fileErrors";
import { formatSize } from "./fileList";
import { maxPreviewSize } from "./filePreview";
import type { PdfDocument } from "./pdf-document";

/** The File panel's preview of the one selected file: an image, text, Markdown, a PDF, or why none shows. */
export function FilePreviewPane({ store, hostName }: { store: FileBrowserStore; hostName: string }) {
  const { t } = useTranslation();
  const preview = useStore(store, (s) => s.preview);

  let body: ReactNode;
  if (preview === null) body = <Notice>{t("files.preview.empty")}</Notice>;
  else if (preview.state === "loading") body = <Loading />;
  else if (preview.state === "markdown") {
    body = <SafeMarkdown text={preview.text} className="text-foreground min-h-0 flex-1 overflow-auto p-3 text-sm select-text" />;
  } else if (preview.state === "pdf") {
    body = <PdfPreview key={preview.path} bytes={preview.bytes} />;
  } else if (preview.state === "text") {
    body = (
      <pre className="text-foreground min-h-0 flex-1 overflow-auto p-3 font-mono text-xs leading-relaxed whitespace-pre select-text">
        {preview.text}
      </pre>
    );
  } else if (preview.state === "image") {
    body = <ImagePreview key={preview.path} name={preview.name} type={preview.type} bytes={preview.bytes} />;
  } else if (preview.state === "tooLarge") {
    body = <Notice>{t("files.preview.tooLarge", { size: formatSize(maxPreviewSize) })}</Notice>;
  } else if (preview.state === "binary") {
    body = <Notice>{t("files.preview.binary")}</Notice>;
  } else {
    body = <Notice alert>{errorText(t, preview.error, hostName)}</Notice>;
  }

  return (
    <section aria-label={t("files.preview.region")} aria-busy={preview?.state === "loading"}
      className="border-border flex min-h-0 min-w-0 flex-1 flex-col border-t @min-[36rem]:border-t-0 @min-[36rem]:border-l">
      {preview && (
        <h3 className="text-muted-foreground shrink-0 truncate px-3 pt-2 font-mono text-xs" title={preview.path}>
          {preview.name}
        </h3>
      )}
      {body}
    </section>
  );
}

function Loading() {
  const { t } = useTranslation();
  return (
    <Notice>
      <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden />
      {t("files.preview.loading")}
    </Notice>
  );
}

function Notice({ children, alert = false }: { children: ReactNode; alert?: boolean }) {
  return (
    <p role={alert ? "alert" : undefined}
      className={cn(alert ? "text-destructive" : "text-muted-foreground", "flex items-center justify-center gap-2 p-3 text-center text-xs")}>
      {children}
    </p>
  );
}

/** Draws image bytes through an object URL, released when the image changes or the pane goes. */
function ImagePreview({ name, type, bytes }: { name: string; type: string; bytes: Uint8Array }) {
  const { t } = useTranslation();
  const [broken, setBroken] = useState(false);
  // The URL lives exactly as long as the element showing it.
  const show = useCallback((image: HTMLImageElement | null) => {
    if (!image) return;
    const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }));
    image.src = url;
    return () => URL.revokeObjectURL(url);
  }, [bytes, type]);
  if (broken) return <Notice>{t("files.preview.imageFailed")}</Notice>;
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-3">
      <img ref={show} alt={name} onError={() => setBroken(true)} className="max-h-full max-w-full object-contain" />
    </div>
  );
}

/** How the PDF for `bytes` stands; a state for other bytes (a re-read file) counts as opening. */
type PdfState = { bytes: Uint8Array } & ({ phase: "open"; document: PdfDocument } | { phase: "failed" });

/**
 * Draws a PDF one page at a time with Previous / Next. The renderer loads only when a PDF is
 * first shown, and the document is freed when other bytes are shown or the pane goes.
 */
function PdfPreview({ bytes }: { bytes: Uint8Array }) {
  const { t } = useTranslation();
  const [state, setState] = useState<PdfState | null>(null);
  const [page, setPage] = useState(1);
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    let live = true;
    let opened: PdfDocument | null = null;
    import("./pdf-document")
      .then(({ openPdf }) => openPdf(bytes))
      .then((document) => {
        if (live) {
          opened = document;
          setState({ bytes, phase: "open", document });
        } else document.destroy();
      }, () => {
        if (live) setState({ bytes, phase: "failed" });
      });
    return () => {
      live = false;
      opened?.destroy();
    };
  }, [bytes]);

  const current = state?.bytes === bytes ? state : null;
  const document = current?.phase === "open" ? current.document : null;
  const shown = document ? Math.min(page, document.pages) : page;
  useEffect(() => {
    if (!document || !canvas.current) return;
    const stop = new AbortController();
    const width = canvas.current.parentElement?.clientWidth || 600;
    document.renderPage(shown, canvas.current, width, stop.signal).catch(() => {
      if (!stop.signal.aborted) setState({ bytes, phase: "failed" });
    });
    return () => stop.abort();
  }, [bytes, document, shown]);

  if (current === null) return <Loading />;
  if (current.phase === "failed") return <Notice>{t("files.preview.pdfFailed")}</Notice>;
  const pages = current.document.pages;
  const label = t("files.preview.page", { page: shown, pages });
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="text-muted-foreground flex shrink-0 items-center justify-center gap-1 px-3 py-1 text-xs">
        <IconButton label={t("files.preview.previousPage")} disabled={shown <= 1} onClick={() => setPage(shown - 1)}>
          <ChevronLeft />
        </IconButton>
        <span className="tabular-nums" aria-live="polite">{label}</span>
        <IconButton label={t("files.preview.nextPage")} disabled={shown >= pages} onClick={() => setPage(shown + 1)}>
          <ChevronRight />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-3 pb-3">
        <canvas ref={canvas} aria-label={label} className="h-auto w-full shadow-sm" />
      </div>
    </div>
  );
}
