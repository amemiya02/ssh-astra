import { useTranslation } from "react-i18next";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import { forwardSpec } from "./pasted-ssh";
import type { SshCommandHost } from "./ssh-command";

/**
 * What a pasted `ssh` command brings beyond the Host fields: its Port forwards, a Jump host no
 * saved Host matches, and every part left out (never dropped without saying so).
 */
export function SshCommandNotes({ host, id }: { host: SshCommandHost; id?: string }) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  if (host.forwards.length === 0 && host.unmatchedJump === undefined && host.unsupported.length === 0) return null;
  return (
    <div id={id} className="text-muted-foreground grid gap-1.5 text-xs">
      {host.forwards.length > 0 && (
        <div>
          <p>{t("sshCommand.forwards")}</p>
          <ul className="font-mono" dir="ltr">
            {host.forwards.map((forward, index) => <li key={index}>{privacy.text(forwardSpec(forward))}</li>)}
          </ul>
        </div>
      )}
      {host.unmatchedJump !== undefined && (
        <p role="status">{t("sshCommand.unmatchedJump", { jump: privacy.text(host.unmatchedJump) })}</p>
      )}
      {host.unsupported.length > 0 && (
        <div>
          <p>{t("sshCommand.unsupported")}</p>
          <ul className="flex flex-wrap gap-1 font-mono" dir="ltr">
            {host.unsupported.map((part) => (
              <li key={part} className="bg-muted rounded px-1.5 py-0.5 break-all">{privacy.text(part)}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
