import { ClipboardCopy, Copy, FoldVertical, RotateCcw, ScrollText, UnfoldVertical } from "lucide-react";
import { useTranslation } from "react-i18next";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { copyTextWithToast } from "@/features/toasts/copyFeedback";
import type { CommandMark, CommandMarks } from "./command-marks";

interface ItemsProps {
  mark: CommandMark;
  /** The command's output now; a running command's output so far. */
  output(): string | undefined;
  /** Whether the Terminal shows an empty prompt to run the command at. */
  canRerun: boolean;
  /** Run again: types the mark's command line, asking first when it is not `trusted`. */
  rerun(mark: CommandMark): void;
  /** Folds or unfolds the command's output. */
  folds: CommandFolds;
}

export type CommandFolds = Pick<CommandMarks, "canFold" | "folded" | "fold" | "unfold">;

interface Props extends ItemsProps {
  /** The mark's box, relative to the Terminal surface. */
  left: number;
  top: number;
  height: number;
  onClose(): void;
}

/** Copy a command, its output or both, fold its output, or run it again: the items of a Command mark's menu. */
export function CommandMarkMenuItems({ mark, output, canRerun, rerun, folds }: ItemsProps) {
  const { t } = useTranslation();
  const commandLine = mark.commandLine || undefined;
  const text = output();
  const copy = (value: string | undefined) => {
    if (value !== undefined) void copyTextWithToast(value).catch(() => undefined);
  };
  return (
    <>
      <DropdownMenuItem disabled={!commandLine} onSelect={() => copy(commandLine)}>
        <Copy />{t("terminal.commandMark.copyCommand")}
      </DropdownMenuItem>
      <DropdownMenuItem disabled={!text} onSelect={() => copy(output())}>
        <ScrollText />{t("terminal.commandMark.copyOutput")}
      </DropdownMenuItem>
      <DropdownMenuItem disabled={!commandLine} onSelect={() => {
        const current = output();
        copy(commandLine && (current ? `${commandLine}\n${current}` : commandLine));
      }}>
        <ClipboardCopy />{t("terminal.commandMark.copyCommandAndOutput")}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      {folds.folded(mark)
        ? (
          <DropdownMenuItem onSelect={() => folds.unfold(mark)}>
            <UnfoldVertical />{t("terminal.commandMark.unfold")}
          </DropdownMenuItem>
        )
        : (
          <DropdownMenuItem disabled={!folds.canFold(mark)} onSelect={() => folds.fold(mark)}>
            <FoldVertical />{t("terminal.commandMark.fold")}
          </DropdownMenuItem>
        )}
      <DropdownMenuItem disabled={!commandLine || !canRerun} onSelect={() => { if (commandLine) rerun(mark); }}>
        <RotateCcw />{t("terminal.commandMark.rerun")}
      </DropdownMenuItem>
    </>
  );
}

/** A Command mark's menu, opened by clicking its mark. */
export function CommandMarkMenu({ left, top, height, onClose, ...items }: Props) {
  const { t } = useTranslation();
  return (
    <DropdownMenu open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DropdownMenuTrigger asChild>
        <span aria-hidden className="pointer-events-none absolute w-0" style={{ left, top, height }} />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="right" align="start" sideOffset={6} aria-label={t("terminal.commandMark.menu")}
        onCloseAutoFocus={(event) => event.preventDefault()}>
        <CommandMarkMenuItems {...items} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
