import { Fragment, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DiffLines } from "@/features/files/DiffLines";
import { formatSize } from "@/features/files/fileList";
import type { FileSummary, WritePreview } from "@/lib/ipc/agent-review";
import { cn } from "@/lib/utils";
import { useSetting } from "@/lib/storage";
import { terminalSetting } from "@/features/terminal/terminal-prefs";
import { maxPreviewSize } from "@/features/files/filePreview";
import { agentAccessSetting } from "./agent-access";
import { decideAgentReview, agentReview } from "./agent-review";

export function AgentReviewDialog() {
  const { t, i18n } = useTranslation();
  const reject = useRef<HTMLButtonElement>(null);
  const review = useStore(agentReview);
  const [{ enabled }] = useSetting(agentAccessSetting);
  const [{ shellIntegration }] = useSetting(terminalSetting);
  const disabled = !enabled || (review?.request.kind === "command" && !shellIntegration);
  useEffect(() => {
    if (review && disabled) decideAgentReview(review, "unavailable");
  }, [disabled, review]);
  if (!review || disabled) return null;
  const { request } = review;
  const file = request.kind === "fileWrite";
  const decline = () => decideAgentReview(review, "reject");
  const bytes = (count: number) => t("agentAccess.fileReview.bytes", {
    count,
    bytes: new Intl.NumberFormat(i18n.resolvedLanguage).format(count),
  });
  return (
    <Dialog key={request.id} open onOpenChange={(open) => !open && decline()}>
      <DialogContent showCloseButton={false} className={cn("max-h-[calc(100vh-2rem)] overflow-y-auto", file && "sm:max-w-3xl")} onOpenAutoFocus={(event) => {
        event.preventDefault();
        if (document.hasFocus()) reject.current?.focus();
      }}>
        <DialogHeader>
          <DialogTitle>{file ? t("agentAccess.fileReview.title") : t("agentAccess.review.title")}</DialogTitle>
          <DialogDescription>{file ? t("agentAccess.fileReview.description") : t("agentAccess.review.description")}</DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted-foreground">{t("agentAccess.review.host")}</dt>
          <dd className="break-all"><bdi>{request.host}</bdi></dd>
          <dt className="text-muted-foreground">{t("agentAccess.review.terminal")}</dt>
          <dd>{t("agentAccess.review.terminalId", { id: request.terminalId })}</dd>
          {file && <>
            <dt className="text-muted-foreground">{t("agentAccess.fileReview.current")}</dt>
            <dd>{request.preview.current ? bytes(request.preview.current.size) : t("agentAccess.fileReview.newFile")}</dd>
            <dt className="text-muted-foreground">{t("agentAccess.fileReview.size")}</dt>
            <dd>{bytes(request.preview.proposed.size)}</dd>
          </>}
        </dl>
        {file && <p className="text-muted-foreground text-sm">{t("agentAccess.fileReview.path")}</p>}
        <pre dir="ltr" className="bg-surface text-foreground max-h-[35vh] overflow-auto rounded-md border p-3 text-sm wrap-anywhere whitespace-break-spaces">
          <code>{file ? request.path.slice(1).split("/").map((segment, index) => (
            <Fragment key={index}>/<bdi>{segment}</bdi></Fragment>
          )) : request.command}</code>
        </pre>
        {file && <WritePreviewBody preview={request.preview} />}
        <DialogFooter>
          <Button ref={reject} variant="outline" onClick={decline}>{t("agentAccess.review.reject")}</Button>
          <Button onClick={() => decideAgentReview(review, file ? "approve" : "copy")}>
            {file ? t("agentAccess.fileReview.approve") : t("agentAccess.review.copy")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The core's preview of a file write: the diff, or each side's size and SHA-256. */
function WritePreviewBody({ preview }: { preview: WritePreview }) {
  const { t } = useTranslation();
  const { body } = preview;
  if (body.kind !== "diff") {
    const note = body.kind === "binary"
      ? t("agentAccess.fileReview.binary")
      : t("agentAccess.fileReview.tooLarge", { size: formatSize(maxPreviewSize) });
    return (
      <section aria-label={t("agentAccess.fileReview.changes")} className="flex flex-col gap-2 text-sm">
        <p className="text-muted-foreground">{note}</p>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
          <Digest label={t("agentAccess.fileReview.current")} summary={preview.current} />
          <Digest label={t("agentAccess.fileReview.proposed")} summary={preview.proposed} />
        </dl>
      </section>
    );
  }
  if (body.identical) return <p role="status" className="text-muted-foreground text-sm">{t("agentAccess.fileReview.identical")}</p>;
  const notes: string[] = [];
  const { lineEndings, finalNewline } = body;
  if (lineEndings.left !== lineEndings.right && lineEndings.left !== "none" && lineEndings.right !== "none") {
    notes.push(t("files.compare.lineEndings", {
      left: t(`files.compare.lineEndingNames.${lineEndings.left}`),
      right: t(`files.compare.lineEndingNames.${lineEndings.right}`),
    }));
  }
  if (preview.current && finalNewline.left !== finalNewline.right) {
    notes.push(finalNewline.left ? t("agentAccess.fileReview.proposedNoFinalNewline") : t("agentAccess.fileReview.currentNoFinalNewline"));
  }
  if (body.approximate) notes.push(t("files.compare.approximate"));
  return (
    <section className="flex flex-col gap-2">
      <div className="text-muted-foreground flex flex-col gap-0.5 text-xs">
        <p className="tabular-nums">{t("files.compare.summary", { added: body.added, removed: body.removed })}</p>
        {notes.map((note) => <p key={note}>{note}</p>)}
      </div>
      <DiffLines rows={body.rows} label={t("agentAccess.fileReview.changes")} className="h-[min(20rem,40vh)] flex-none" />
    </section>
  );
}

function Digest({ label, summary }: { label: string; summary: FileSummary | null }) {
  const { t, i18n } = useTranslation();
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 flex-col">
        {summary ? <>
          <span>{t("agentAccess.fileReview.bytes", {
            count: summary.size,
            bytes: new Intl.NumberFormat(i18n.resolvedLanguage).format(summary.size),
          })}</span>
          <span className="font-mono text-xs break-all">
            {t("agentAccess.fileReview.sha256", { hash: summary.sha256 ?? t("agentAccess.fileReview.notRead") })}
          </span>
        </> : t("agentAccess.fileReview.newFile")}
      </dd>
    </>
  );
}
