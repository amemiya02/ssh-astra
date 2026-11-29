import { CircleAlert, TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { LinkedText } from "@/components/LinkedText";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import type { CommandError } from "@/lib/ipc/connect";

const alertClass =
  "border-destructive/30 bg-destructive/8 dark:bg-destructive/12 m-4 max-w-2xl rounded-lg border px-3.5 py-3";

/**
 * Why a connect failed. A changed host key gets a prominent red warning and,
 * deliberately, no way to replace the recorded key from here. In privacy mode addresses show
 * their stand-ins: saved Hosts', IP literals and `addresses` (e.g. a Temporary Host's).
 */
export function ConnectErrorPanel({ error, addresses = [] }: { error: CommandError; addresses?: readonly string[] }) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const shown = (text: string) => privacy.text(text, addresses);
  if (error.kind === "sshLinkTargetChanged") {
    return <p role="alert" className={alertClass}>{t("connect.errors.sshLinkTargetChanged")}</p>;
  }
  // Set when a Jump host on the way failed rather than the Host itself.
  const jumpHost = error.details?.jumpHost;
  const hop = jumpHost === undefined ? null : <p className="mt-1.5 font-medium">{t("connect.atJumpHost", { name: shown(String(jumpHost)) })}</p>;

  if (error.kind === "hostKeyMismatch" && error.details) {
    const d = error.details;
    const recordedInFile = d.knownHostsPath !== undefined;
    return (
      <div role="alert" className={alertClass}>
        <h2 className="text-destructive flex items-center gap-2 font-semibold">
          <TriangleAlert className="size-4 shrink-0" aria-hidden />
          {t("connect.mismatch.title")}
        </h2>
        {hop}
        <p className="mt-1.5">{t("connect.mismatch.body", { host: privacy.address(String(d.host)) })}</p>
        <dl className="mt-3 grid gap-2">
          <div className="bg-muted rounded-lg border px-3.5 py-3">
            <dt className="text-muted-foreground text-xs">
              {recordedInFile ? t("connect.mismatch.recorded", { line: d.line }) : t("connect.mismatch.recordedForRun")}
            </dt>
            <dd className="mt-1 font-mono break-all">{d.knownFingerprint}</dd>
          </div>
          <div className="bg-muted rounded-lg border px-3.5 py-3">
            <dt className="text-muted-foreground text-xs">{t("connect.mismatch.presented")}</dt>
            <dd className="text-destructive mt-1 font-mono break-all">{d.fingerprint}</dd>
          </div>
        </dl>
        <p className="text-muted-foreground mt-3 text-xs">
          {recordedInFile ? t("connect.mismatch.fix", { path: d.knownHostsPath, line: d.line }) : t("connect.mismatch.fixForRun")}
        </p>
      </div>
    );
  }

  const known = [
    "unreachable",
    "timedOut",
    "hostKeyDeclined",
    "hostKeyRevoked",
    "authenticationFailed",
    "proxyInvalidConfiguration",
    "proxyInvalidTarget",
    "proxyUnreachable",
    "proxyTimedOut",
    "proxyInvalidResponse",
    "proxyAuthenticationFailed",
    "proxyConnectFailed",
    "proxyCommandInvalid",
    "proxyCommandTarget",
    "proxyCommandStart",
    "proxyCommandFailed",
    "cancelled",
    "keyUnreadable",
    "keyPassphraseIncorrect",
    "keyRejected",
    "agentKeysRejected",
    "noSupportedMethod",
  ] as const;
  const kind = known.find((k) => k === error.kind);
  // Authentication errors carry `keyPath`, `reason` or `methods` for their copy.
  const details = Object.fromEntries(Object.entries(error.details ?? {}).map(([key, value]) =>
    [key, typeof value === "string" ? shown(value) : value]));
  return (
    <div role="alert" className={alertClass}>
      <p className="text-destructive flex items-center gap-2 font-semibold">
        <CircleAlert className="size-4 shrink-0" aria-hidden />
        <span className="break-all">{kind ? t(`connect.errors.${kind}`, details) : t("connect.errors.generic")}</span>
      </p>
      {hop}
      {/* A ProxyCommand's output may hold a sign-in address. */}
      <p className="text-muted-foreground mt-1 break-all whitespace-pre-wrap"><LinkedText text={error.message} shown={shown} /></p>
    </div>
  );
}
