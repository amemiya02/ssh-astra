import { ArrowLeftRight, LoaderCircle } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { IconButton } from "@/components/IconButton";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import { cn } from "@/lib/utils";
import { fileCompare, loadComparison, type CompareFile, type ComparePlace, type ComparisonState } from "./file-compare";
import { errorText } from "./fileErrors";
import { DiffLines } from "./DiffLines";
import { formatSize } from "./fileList";
import { maxPreviewSize } from "./filePreview";
import { diffRows, type TextComparison } from "./text-diff";

/** Unchanged lines kept beside each change; longer runs fold. */
const context = 3;

/**
 * The read-only comparison of two text files (`fileCompare.shown`), one per Window. Both are read
 * when it opens, through the File panels they were chosen in.
 */
export function FileCompareDialog() {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const shown = useStore(fileCompare, (s) => s.shown);
  const [result, setResult] = useState<{ for: typeof shown; state: ComparisonState } | null>(null);

  useEffect(() => {
    if (!shown) return;
    let current = true;
    void loadComparison(shown.left, shown.right).then((state) => {
      if (current) setResult({ for: shown, state });
    });
    return () => {
      current = false;
    };
  }, [shown]);

  const state: ComparisonState = result?.for === shown && result ? result.state : { state: "loading" };
  const place = (where: ComparePlace) => where.kind === "local" ? t("files.compare.local") : privacy.hostName(where.host);
  const close = () => fileCompare.getState().close();

  return (
    <Dialog open={shown !== null} onOpenChange={(open) => !open && close()}>
      {shown && (
        <DialogContent showCloseButton={false} aria-busy={state.state === "loading"}
          className="flex h-[min(48rem,calc(100vh-4rem))] max-w-[calc(100%-2rem)] flex-col gap-3 sm:max-w-[min(72rem,calc(100vw-4rem))]">
          <DialogHeader className="flex-row items-start gap-2">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <DialogTitle>{t("files.compare.title")}</DialogTitle>
              <DialogDescription className="text-xs">{t("files.compare.description")}</DialogDescription>
            </div>
            <IconButton label={t("files.compare.swap")} onClick={() => fileCompare.getState().swap()}>
              <ArrowLeftRight />
            </IconButton>
          </DialogHeader>
          <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 text-xs">
            <FileLine sign="−" label={t("files.compare.first")} place={place(shown.left.place)} file={shown.left} className="text-destructive" />
            <FileLine sign="+" label={t("files.compare.second")} place={place(shown.right.place)} file={shown.right} className="text-success" />
          </dl>
          <ComparisonBody state={state} left={shown.left} right={shown.right} placeName={place} />
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={close}>{t("files.compare.close")}</Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}

function FileLine({ sign, label, place, file, className }: { sign: string; label: string; place: string; file: CompareFile; className: string }) {
  return (
    <>
      <dt className={cn("font-mono font-semibold", className)}><span aria-hidden>{sign}</span><span className="sr-only">{label}</span></dt>
      <dd className="flex min-w-0 gap-2">
        <span className="shrink-0 font-medium">{place}</span>
        <span className="text-muted-foreground truncate font-mono" title={file.path}>{file.path}</span>
      </dd>
    </>
  );
}

function ComparisonBody({ state, left, right, placeName }: {
  state: ComparisonState;
  left: CompareFile;
  right: CompareFile;
  placeName(place: ComparePlace): string;
}) {
  const { t } = useTranslation();
  const side = (which: "left" | "right") => (which === "left" ? left : right);
  switch (state.state) {
    case "loading":
      return (
        <Notice>
          <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden />
          {t("files.compare.loading")}
        </Notice>
      );
    case "tooLarge":
      return <Notice alert>{t("files.compare.tooLarge", { name: side(state.side).name, size: formatSize(maxPreviewSize) })}</Notice>;
    case "binary":
      return <Notice alert>{t("files.compare.binary", { name: side(state.side).name })}</Notice>;
    case "failed": {
      const file = side(state.side);
      return <Notice alert>{t("files.compare.failed", { name: file.name, error: errorText(t, state.error, placeName(file.place)) })}</Notice>;
    }
    case "ready":
      return <Comparison comparison={state.comparison} left={left} right={right} />;
  }
}

function Comparison({ comparison, left, right }: { comparison: TextComparison; left: CompareFile; right: CompareFile }) {
  const { t } = useTranslation();
  const { lineEndings, finalNewline } = comparison;
  const notes: string[] = [];
  if (lineEndings.left !== lineEndings.right && lineEndings.left !== "none" && lineEndings.right !== "none") {
    notes.push(t("files.compare.lineEndings", {
      left: t(`files.compare.lineEndingNames.${lineEndings.left}`),
      right: t(`files.compare.lineEndingNames.${lineEndings.right}`),
    }));
  }
  if (finalNewline.left !== finalNewline.right) {
    notes.push(t("files.compare.finalNewline", { name: (finalNewline.left ? right : left).name }));
  }
  if (comparison.approximate) notes.push(t("files.compare.approximate"));

  if (comparison.identical) return <Notice>{t("files.compare.identical")}</Notice>;
  return (
    <>
      <div className="text-muted-foreground flex flex-col gap-0.5 text-xs">
        <p role="status" className="tabular-nums">
          {t("files.compare.summary", { added: comparison.added, removed: comparison.removed })}
        </p>
        {notes.map((note) => <p key={note}>{note}</p>)}
      </div>
      <DiffList comparison={comparison} />
    </>
  );
}

/** The lines, unified. Unchanged runs fold into buttons. */
function DiffList({ comparison }: { comparison: TextComparison }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set());
  const rows = useMemo(() => diffRows(comparison.lines, context, expanded), [comparison, expanded]);
  return <DiffLines rows={rows} label={t("files.compare.lines")} onExpand={(from) => setExpanded(new Set([...expanded, from]))} />;
}

function Notice({ children, alert = false }: { children: ReactNode; alert?: boolean }) {
  return (
    <p role={alert ? "alert" : "status"}
      className={cn(alert ? "text-destructive" : "text-muted-foreground", "flex min-h-24 flex-1 items-center justify-center gap-2 p-3 text-center text-sm")}>
      {children}
    </p>
  );
}
