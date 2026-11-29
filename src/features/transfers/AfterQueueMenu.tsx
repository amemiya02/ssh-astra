import { BellRing, ListEnd, Power } from "lucide-react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { showToast } from "@/features/toasts/toastStore";
import type { AfterQueue } from "@/lib/ipc/transfers";
import { cn } from "@/lib/utils";
import { hasUnfinished, transfersStore, useTransfers } from "./transfersStore";

const choices = ["none", "notify", "quit"] as const;
type Choice = (typeof choices)[number];

/**
 * The transfer lists' menu for what to do once every transfer finishes: nothing, a notification
 * or quitting. It is one-time and shared by every Window; it can be set only while something is
 * unfinished.
 */
export function AfterQueueMenu() {
  const { t } = useTranslation();
  const afterQueue = useTransfers((s) => s.afterQueue);
  const unfinished = useTransfers((s) => hasUnfinished(s.transfers));
  const label =
    afterQueue === "notify"
      ? t("transfers.afterQueue.setNotify")
      : afterQueue === "quit"
        ? t("transfers.afterQueue.setQuit")
        : t("transfers.afterQueue.label");
  const Icon = afterQueue === "notify" ? BellRing : afterQueue === "quit" ? Power : ListEnd;
  const choose = (choice: Choice) => {
    const action: AfterQueue | null = choice === "none" ? null : choice;
    void transfersStore.getState().setAfterQueue(action).catch(() =>
      showToast((translate) => translate("transfers.afterQueue.failed"), "error"));
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton
          label={label}
          disabled={!unfinished && afterQueue === null}
          className={cn(afterQueue !== null && "text-primary hover:text-primary")}
        >
          <Icon />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>{t("transfers.afterQueue.label")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={afterQueue ?? "none"}>
          {choices.map((choice) => (
            <DropdownMenuRadioItem key={choice} value={choice} onSelect={() => choose(choice)}>
              {t(`transfers.afterQueue.${choice}`)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
