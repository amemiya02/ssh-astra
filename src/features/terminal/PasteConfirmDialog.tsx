import { Fragment, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { findDangerousCommands } from "./dangerous-commands";
import { reviewPaste, type PasteChoice, type PendingPaste } from "./terminal-input";

export interface PasteAnswer {
  choice: PasteChoice;
  /** The text as edited in the dialog (`answerPaste` says what it sends). */
  text: string;
}

interface PasteConfirmDialogProps {
  paste: PendingPaste | null;
  /** Offer "Send line by line" (the Terminal can take a timed send). */
  lineByLine?: boolean;
  onCloseAutoFocus?(event: Event): void;
  onConfirm(answer: PasteAnswer): void;
  onCancel(): void;
}

/** Asks before a paste. The text can be edited there; every edit is checked again (`reviewPaste`). */
export function PasteConfirmDialog({ paste, lineByLine = false, onCloseAutoFocus, onConfirm, onCancel }: PasteConfirmDialogProps) {
  return (
    <Dialog open={paste !== null} onOpenChange={(open) => !open && onCancel()}>
      {paste && (
        <DialogContent onCloseAutoFocus={onCloseAutoFocus} showCloseButton={false} className="max-w-[calc(100%-2rem)] p-5 sm:max-w-130">
          <PasteReview paste={paste} lineByLine={lineByLine} onConfirm={onConfirm} onCancel={onCancel} />
        </DialogContent>
      )}
    </Dialog>
  );
}

function PasteReview({ paste, lineByLine, onConfirm, onCancel }: {
  paste: PendingPaste;
  lineByLine: boolean;
  onConfirm(answer: PasteAnswer): void;
  onCancel(): void;
}) {
  const { t } = useTranslation();
  const [edit, setEdit] = useState({ source: paste, text: paste.text });
  if (edit.source !== paste) setEdit({ source: paste, text: paste.text });
  const review = edit.source === paste ? reviewPaste(edit.text) : paste;
  const hasInvisibleCharacters = !!review.invisibleCharacters?.length;
  const dangers = findDangerousCommands(review.text);
  const textLines = review.text.split(/\r\n|\r|\n/);
  const answer = (choice: PasteChoice) => onConfirm({ choice, text: review.text });

  let previewOffset = 0;
  const markedText = review.invisibleCharacters?.map(({ character, offset, line, column }) => {
    const precedingText = review.text.slice(previewOffset, offset);
    previewOffset = offset + character.length;
    const code = character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");

    return (
      <Fragment key={offset}>
        {precedingText}
        <mark
          dir="ltr"
          className="bg-warning/20 text-foreground rounded px-0.5 font-semibold"
          title={t("terminal.paste.invisiblePosition", { line, column })}
        >
          [U+{code}]
        </mark>
      </Fragment>
    );
  });

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {hasInvisibleCharacters ? t("terminal.paste.invisibleTitle") : t("terminal.paste.title", { count: review.lines })}
        </DialogTitle>
        <DialogDescription>
          {hasInvisibleCharacters && t("terminal.paste.invisibleBody")}
          {review.lines > 1 && <span className="block">{t("terminal.paste.body")}</span>}
        </DialogDescription>
      </DialogHeader>
      <textarea
        aria-label={t("terminal.paste.text")}
        spellCheck={false}
        rows={Math.min(8, Math.max(3, textLines.length))}
        dir="ltr"
        className="border-input bg-muted focus-visible:ring-ring max-h-48 min-w-0 resize-y rounded-lg border px-3.5 py-3 font-mono text-xs outline-none focus-visible:ring-1"
        value={edit.text}
        onChange={(event) => setEdit({ source: paste, text: event.target.value })}
      />
      {hasInvisibleCharacters && (
        <pre className="bg-muted max-h-32 overflow-auto rounded-lg border px-3.5 py-3 font-mono text-xs break-all whitespace-pre-wrap">
          {markedText}
          {review.text.slice(previewOffset)}
        </pre>
      )}
      {dangers.length > 0 && (
        <div data-danger className="grid gap-1.5 text-sm">
          <p className="text-destructive">{t("terminal.paste.dangerBody", { count: dangers.length })}</p>
          <ul className="bg-surface grid max-h-28 gap-1.5 overflow-auto rounded-md border p-3">
            {dangers.map((danger) => {
              const lineText = textLines[danger.line - 1] ?? "";
              const from = danger.column - 1;
              return (
                <li key={`${danger.line}:${danger.column}`} className="grid gap-0.5">
                  <span className="text-muted-foreground text-xs">{t("terminal.paste.dangerLine", { line: danger.line })}</span>
                  <code dir="ltr" className="font-mono text-xs wrap-anywhere whitespace-pre-wrap">
                    {lineText.slice(0, from)}
                    <mark className="bg-destructive/15 text-foreground rounded px-0.5 font-semibold">{danger.text}</mark>
                    {lineText.slice(from + danger.text.length)}
                  </code>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" autoFocus={hasInvisibleCharacters} onClick={onCancel}>
          {t("terminal.paste.cancel")}
        </Button>
        {review.lines > 1 && (
          <Button type="button" variant="outline" size="sm" onClick={() => answer("joined")}>
            {t("terminal.paste.joined")}
          </Button>
        )}
        {review.lines > 1 && lineByLine && (
          <Button type="button" variant="outline" size="sm" onClick={() => answer("lineByLine")}>
            {t("terminal.paste.lineByLine")}
          </Button>
        )}
        <Button type="button" size="sm" autoFocus={!hasInvisibleCharacters} disabled={review.lines === 0} onClick={() => answer("asIs")}>
          {t("terminal.paste.confirm")}
        </Button>
      </DialogFooter>
    </>
  );
}
