import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useHosts } from "@/features/hosts/hostsStore";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import type { Host } from "@/lib/ipc/hosts";
import type { SshLinkTarget } from "@/lib/ipc/launches";
import { matchSshLink } from "./ssh-links";

/** Asks before an `ssh://` link or `sshastra connect` connects; Cancel has the focus. */
export function SshLinkConfirmation({ target, onConnect, onCancel }: {
  target: SshLinkTarget;
  onConnect(host: Host | undefined): void;
  onCancel(): void;
}) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const hosts = useHosts((state) => state.tree.hosts);
  const cancel = useRef<HTMLButtonElement>(null);
  const host = matchSshLink(hosts, target);
  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent showCloseButton={false} className="sm:max-w-100" onOpenAutoFocus={(event) => {
        event.preventDefault();
        cancel.current?.focus();
      }}>
        <DialogHeader>
          <DialogTitle>{t("sshLink.title")}</DialogTitle>
          <DialogDescription>
            {host ? t("sshLink.savedHost", { name: privacy.hostName(host) }) : t("sshLink.quickConnect")}
          </DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted-foreground">{t("hosts.fields.address")}</dt>
          <dd className="font-mono break-all" dir="ltr">{privacy.address(target.address)}</dd>
          <dt className="text-muted-foreground">{t("hosts.fields.port")}</dt>
          <dd className="font-mono">{target.port}</dd>
          <dt className="text-muted-foreground">{t("hosts.fields.user")}</dt>
          <dd className="font-mono break-all" dir="ltr">{target.user}</dd>
        </dl>
        <DialogFooter>
          <Button ref={cancel} variant="outline" onClick={onCancel}>{t("tabs.cancel")}</Button>
          <Button onClick={() => onConnect(host)}>{t("sshLink.connect")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
