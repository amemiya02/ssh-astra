import { Lightbulb, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import { Button } from "@/components/ui/button";
import type { CommandFix } from "./command-fixes";

interface Props {
  fix: CommandFix;
  /** Fills a command into the command line, or opens a link. */
  onUse(): void;
  onDismiss(): void;
}

/** The fix offered for the command that just finished, in the Terminal's lower-right corner. */
export function CommandFixPrompt({ fix, onUse, onDismiss }: Props) {
  const { t } = useTranslation();
  return (
    <div role="group" aria-label={t("terminal.commandFix.label")}
      className="bg-popover text-popover-foreground shadow-overlay absolute right-4 bottom-2 z-10 flex max-w-[min(40rem,calc(100%-2rem))] items-center gap-2 rounded-lg border py-1 pr-1 pl-2 text-xs">
      <Lightbulb aria-hidden className="text-primary size-3.5 shrink-0" />
      <span className="text-muted-foreground shrink-0">{t(`terminal.commandFix.rules.${fix.rule}`)}</span>
      <code dir="ltr" className="min-w-0 truncate font-mono" title={fix.text}>{fix.text}</code>
      <Button size="xs" variant="secondary" className="shrink-0" onClick={onUse}
        title={fix.kind === "command" ? t("terminal.commandFix.useTitle") : undefined}>
        {fix.kind === "command" ? t("terminal.commandFix.use") : t("terminal.commandFix.open")}
      </Button>
      <IconButton label={t("terminal.commandFix.dismiss")} tooltipSide="top" onClick={onDismiss}><X /></IconButton>
    </div>
  );
}
