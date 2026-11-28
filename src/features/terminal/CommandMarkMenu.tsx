import { ClipboardCopy, Copy, RotateCcw, ScrollText } from "lucide-react";
import { useTranslation } from "react-i18next";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { copyTextWithToast } from "@/features/toasts/copyFeedback";
import type { CommandMark } from "./command-marks";

interface Props {
  mark: CommandMark;
  /** The mark's box, relative to the Terminal surface. */
  left: number;
  top: number;
  height: number;
  /** The command's output now; a running command's output so far. */
  output(): string | undefined;
  /** Whether the Terminal shows an empty prompt to run the command at. */
  canRerun: boolean;
  rerun(commandLine: string): void;
  onClose(): void;
}

/** Copy a command, its output or both, or run it again; opened by clicking its mark. */
export function CommandMarkMenu({ mark, left, top, height, output, canRerun, rerun, onClose }: Props) {
  const { t } = useTranslation();
  const commandLine = mark.commandLine || undefined;
  const text = output();
  const copy = (value: string | undefined) => {
    if (value !== undefined) void copyTextWithToast(value).catch(() => undefined);
  };
  return (
    <DropdownMenu open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DropdownMenuTrigger asChild>
        <span aria-hidden className="pointer-events-none absolute w-0" style={{ left, top, height }} />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="right" align="start" sideOffset={6} aria-label={t("terminal.commandMark.menu")}
        onCloseAutoFocus={(event) => event.preventDefault()}>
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
        <DropdownMenuItem disabled={!commandLine || !canRerun} onSelect={() => { if (commandLine) rerun(commandLine); }}>
          <RotateCcw />{t("terminal.commandMark.rerun")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
