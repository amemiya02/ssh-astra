import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { Group } from "@/lib/ipc/hosts";

/**
 * Under a field a Group can fill in: where the value comes from while the field is blank, or,
 * once it holds its own value, a one-click way back to the Group's.
 */
export function InheritedNote({
  id,
  from,
  value,
  own,
  onReset,
}: {
  id: string;
  /** The Group that gives the value; nothing is shown without one. */
  from: Group | undefined;
  /** The inherited value, as shown; absent for values too long to show. */
  value?: string;
  /** The field holds its own value. */
  own: boolean;
  onReset(): void;
}) {
  const { t } = useTranslation();
  if (!from) return null;
  if (!own) {
    return (
      <p id={id} className="text-muted-foreground text-xs">
        {value === undefined
          ? t("hosts.inherited.from", { group: from.name })
          : t("hosts.inherited.fromValue", { group: from.name, value })}
      </p>
    );
  }
  return (
    <p className="text-muted-foreground flex flex-wrap items-baseline gap-x-2 text-xs">
      <span id={id}>{t("hosts.inherited.overrides", { group: from.name })}</span>
      <Button type="button" variant="link" size="sm" className="h-auto p-0 text-xs" aria-describedby={id} onClick={onReset}>
        {t("hosts.inherited.reset")}
      </Button>
    </p>
  );
}
