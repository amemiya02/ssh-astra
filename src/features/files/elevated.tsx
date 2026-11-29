import { ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";

/** The "sudo" mark of an elevated File panel, and of the transfers and edits that use one. */
export function ElevatedBadge({ className }: { className?: string }) {
  const { t } = useTranslation();
  return (
    <span
      title={t("files.elevated.badgeTitle")}
      className={cn("border-warning text-warning inline-flex h-4 shrink-0 items-center rounded-sm border px-1 font-mono text-xs leading-none", className)}
    >
      {t("files.elevated.badge")}
    </span>
  );
}

/** "Runs as root through sudo on <Host>", in each confirmation of an elevated File panel. */
export function ElevatedNote({ host }: { host: string | null }) {
  const { t } = useTranslation();
  if (host === null) return null;
  return (
    <p className="text-warning flex items-start gap-1.5 text-xs">
      <ShieldAlert aria-hidden className="mt-px size-3.5 shrink-0" />
      <span>{t("files.elevated.note", { host })}</span>
    </p>
  );
}
