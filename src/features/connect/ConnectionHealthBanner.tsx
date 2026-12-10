import { SignalLow, WifiOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { ConnectionHealth } from "./connection-health";

/**
 * Sits at the top of a connected remote Terminal whose Connection is not normal: a hint while it
 * is slow, and while it does not answer a clear state with Disconnect (nothing disconnects by
 * itself before the keepalive limit).
 */
export function ConnectionHealthBanner({ health, onDisconnect }: {
  health: Exclude<ConnectionHealth, "normal">;
  onDisconnect(): void;
}) {
  const { t } = useTranslation();
  const unresponsive = health === "unresponsive";
  const Icon = unresponsive ? WifiOff : SignalLow;
  return (
    <div className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center px-4">
      <div
        role="status"
        data-connection-health={health}
        className={`bg-popover text-popover-foreground shadow-overlay overlay-enter pointer-events-auto flex max-w-full items-center gap-2 rounded-lg border px-3 py-1.5 text-xs ${
          unresponsive ? "border-destructive/40" : "border-warning/35"
        }`}
      >
        <Icon className={unresponsive ? "text-destructive size-3.5 shrink-0" : "text-warning size-3.5 shrink-0"} aria-hidden />
        <span className="font-medium whitespace-nowrap">{t(`connect.health.${health}`)}</span>
        <span className="text-muted-foreground min-w-0 truncate">{t(`connect.health.${health}Body`)}</span>
        {unresponsive && (
          <Button size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={onDisconnect}>
            {t("connect.health.disconnect")}
          </Button>
        )}
      </div>
    </div>
  );
}
