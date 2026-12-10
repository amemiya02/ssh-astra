import { LoaderCircle, Unplug } from "lucide-react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import type { Host } from "@/lib/ipc/hosts";
import type { ConnectionState } from "@/lib/ipc/terminal";
import { ConnectionDetailsButton } from "./ConnectionDetailsButton";
import { ConnectionSteps, type ObservedProgress } from "./ConnectionView";

interface Props {
  host: Pick<Host, "id" | "name">;
  /** A dropped Connection: being retried, or given up on. */
  state: Exclude<ConnectionState, { state: "connected" | "resumed" }>;
  steps: ObservedProgress[];
  onReconnect(): void;
  /** The Connection's details as text (`formatConnectionDetails`), offered to read and copy. */
  details?(): string;
  /** Addresses the reason may name besides saved Hosts', e.g. a Temporary Host's. */
  addresses?: readonly string[];
}

/**
 * Covers a remote Terminal whose Connection dropped. While automatic tries run it shows
 * their progress; after the last failure it keeps those steps and offers manual Reconnect.
 */
export function DisconnectedOverlay({ host, state, steps, onReconnect, details, addresses }: Props) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  return (
    <div className="bg-overlay absolute inset-0 z-10 flex items-center justify-center p-4 backdrop-blur-[3px]">
      <div className="bg-popover text-popover-foreground shadow-overlay overlay-enter grid max-h-full w-full max-w-lg gap-3.5 overflow-auto rounded-xl border px-5 py-5">
        <div className="grid justify-items-center gap-2 text-center" role="status">
          <p className="flex items-center gap-2 font-semibold">
            <Unplug className="text-destructive size-4 shrink-0" aria-hidden />
            {t("connect.lost.title")}
          </p>
          {state.state === "reconnecting" ? (
            <p className="text-muted-foreground flex items-center gap-1.5 text-xs tabular-nums">
              <LoaderCircle className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
              {t("connect.lost.reconnecting", { attempt: state.attempt, attempts: state.attempts })}
            </p>
          ) : (
            <p className="text-muted-foreground text-xs break-all">
              {disconnectedText(state, privacy.text(state.reason, addresses), t)}
            </p>
          )}
        </div>
        <div className="flex flex-wrap justify-center gap-2">
          {state.state === "disconnected" && (
            <Button size="sm" onClick={onReconnect}>
              {t("connect.lost.reconnect")}
            </Button>
          )}
          {details && <ConnectionDetailsButton details={details} />}
        </div>
        <ConnectionSteps host={host} steps={steps} />
        <p className="text-muted-foreground text-center text-xs text-pretty">{t("connect.lost.newShell")}</p>
      </div>
    </div>
  );
}

/** Why a Connection stays disconnected; `reason` is the core's text with privacy mode applied. */
function disconnectedText(state: Extract<ConnectionState, { state: "disconnected" }>, reason: string, t: TFunction): string {
  if (state.kind === "sshLinkTargetChanged") return t("connect.errors.sshLinkTargetChanged");
  if (state.kind === "userDisconnected") return t("connect.lost.userDisconnected");
  if (state.kind === "serverClosed") {
    return reason ? t("connect.lost.serverClosedWith", { message: reason }) : t("connect.lost.serverClosed");
  }
  return reason || t("connect.lost.failed");
}
