import { LoaderCircle } from "lucide-react";
import { useCallback, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { cn } from "@/lib/utils";
import type { FileBrowserStore } from "./fileBrowsers";
import { errorText } from "./fileErrors";
import { formatSize } from "./fileList";
import { maxPreviewSize } from "./filePreview";

/** The File panel's preview of the one selected file: an image, text, or why neither shows. */
export function FilePreviewPane({ store, hostName }: { store: FileBrowserStore; hostName: string }) {
  const { t } = useTranslation();
  const preview = useStore(store, (s) => s.preview);

  let body: ReactNode;
  if (preview === null) body = <Notice>{t("files.preview.empty")}</Notice>;
  else if (preview.state === "loading") {
    body = (
      <Notice>
        <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden />
        {t("files.preview.loading")}
      </Notice>
    );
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
