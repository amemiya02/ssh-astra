import { FoldVertical, UnfoldVertical } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ContextMenuItem } from "@/components/ui/context-menu";
import { useCommandOutlineSource } from "./command-outline";

/** Fold or unfold every command's output, in a remote Terminal's context menu. */
export function CommandFoldMenuItems({ paneId }: { paneId: string }) {
  const { t } = useTranslation();
  const source = useCommandOutlineSource(paneId);
  if (!source) return null;
  const { marks } = source;
  const commands = marks.commands();
  return (
    <>
      <ContextMenuItem disabled={!commands.some((mark) => marks.canFold(mark))} onSelect={() => marks.foldAll()}>
        <FoldVertical />{t("terminal.commandFold.foldAll")}
      </ContextMenuItem>
      <ContextMenuItem disabled={!commands.some((mark) => marks.folded(mark))} onSelect={() => marks.unfoldAll()}>
        <UnfoldVertical />{t("terminal.commandFold.unfoldAll")}
      </ContextMenuItem>
    </>
  );
}
