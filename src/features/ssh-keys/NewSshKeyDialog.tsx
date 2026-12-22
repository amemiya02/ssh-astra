import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { showToast } from "@/features/toasts/toastStore";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import type { LocalSshKey, SshKeyFolder, SshKeyRequest } from "@/lib/ipc/ssh-keys";
import { useLoaded } from "@/lib/use-loaded";
import { NewSshKeyForm } from "./NewSshKeyForm";

/** Creates an SSH key in `~/.ssh` (Settings → SSH keys, and the command palette). */
export function NewSshKeyDialogContent({ list, create, onClose }: {
  list(): Promise<SshKeyFolder>;
  create(request: SshKeyRequest): Promise<LocalSshKey>;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const [loaded] = useLoaded(list);
  const [busy, setBusy] = useState(false);
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);
  const cancel = (
    <Button type="button" variant="outline" size="sm" onClick={onClose}>{t("sshKeys.cancel")}</Button>
  );
  return (
    <DialogContent
      showCloseButton={false}
      className="max-h-[calc(100vh-2rem)] max-w-[calc(100%-2rem)] overflow-y-auto p-5 sm:max-w-120"
    >
      <DialogHeader>
        <DialogTitle>{t("sshKeys.new.title")}</DialogTitle>
        <DialogDescription>{t("sshKeys.new.description")}</DialogDescription>
      </DialogHeader>
      {loaded.state === "loaded" ? (
        <NewSshKeyForm
          folder={loaded.value}
          busy={busy}
          create={async (request) => {
            setBusy(true);
            try {
              const { name } = await create(request);
              showToast((translate) => translate("sshKeys.created", { name }));
              if (open.current) onClose();
            } finally {
              setBusy(false);
            }
          }}
        >
          <DialogFooter>
            {cancel}
            <Button type="submit" size="sm" disabled={busy}>{t("sshKeys.new.submit")}</Button>
          </DialogFooter>
        </NewSshKeyForm>
      ) : (
        <>
          {loaded.state === "loading"
            ? <p role="status" className="text-muted-foreground text-sm">{t("sshKeys.loading")}</p>
            : <p role="alert" className="text-destructive text-sm wrap-anywhere">{t("sshKeys.loadFailed", { message: privacy.text(loaded.message) })}</p>}
          <DialogFooter>{cancel}</DialogFooter>
        </>
      )}
    </DialogContent>
  );
}
