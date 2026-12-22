import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { copyPublicKey } from "@/features/ssh-keys/copy-public-key";
import { NewSshKeyDialogContent } from "@/features/ssh-keys/NewSshKeyDialog";
import { showToast } from "@/features/toasts/toastStore";
import { usePrivacy } from "@/features/workspace/privacy-mode";
import { useLoaded } from "@/lib/use-loaded";
import { createSshKey, listSshKeys, onSshKeyCreated, revealSshKeys } from "@/lib/ipc/ssh-keys";
import { settingRows } from "./setting-rows";
import { useSettingRowVisible } from "./settings-view";
import { SettingRow } from "./SettingRow";

export function SshKeysSection() {
  return useSettingRowVisible(settingRows.sshKeys) ? <SshKeyList /> : null;
}

function SshKeyList() {
  const { t } = useTranslation();
  const privacy = usePrivacy();
  const { privacyMode } = privacy;
  const [loaded, reload] = useLoaded(listSshKeys);
  const [creating, setCreating] = useState(false);
  // Made here, from the palette or during Key sign-in setup.
  useEffect(() => onSshKeyCreated(() => void reload()), [reload]);

  async function reveal() {
    try {
      await revealSshKeys();
    } catch {
      showToast((translate) => translate("sshKeys.revealFailed"), "error");
    }
  }

  const folder = loaded.state === "loaded" ? loaded.value : null;
  return (
    <>
      <SettingRow setting={settingRows.sshKeys}>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={loaded.state === "loading"} onClick={() => void reload()}>
            {t("sshKeys.refresh")}
          </Button>
          {!privacyMode && folder && (
            <Button variant="outline" size="sm" onClick={() => void reveal()}>{t("sshKeys.reveal")}</Button>
          )}
          <Button size="sm" onClick={() => setCreating(true)}>{t("sshKeys.new.action")}</Button>
        </div>
      </SettingRow>
      <div className="space-y-2 py-3">
        {!privacyMode && folder && (
          <p dir="ltr" className="text-muted-foreground font-mono text-xs wrap-anywhere">{folder.dir}</p>
        )}
        {privacyMode && <p className="text-muted-foreground text-xs">{t("sshKeys.private")}</p>}
        {loaded.state === "loading" && <p role="status" className="text-muted-foreground text-xs">{t("sshKeys.loading")}</p>}
        {loaded.state === "failed" && (
          <p role="alert" className="text-destructive text-xs wrap-anywhere">{t("sshKeys.loadFailed", { message: privacy.text(loaded.message) })}</p>
        )}
        {folder?.keys.length === 0 && <p role="status" className="text-muted-foreground text-xs">{t("sshKeys.empty")}</p>}
        {folder && folder.keys.length > 0 && (
          <ul className="divide-y">
            {folder.keys.map((key) => (
              <li key={key.name} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2">
                <div className="min-w-0 flex-1 space-y-0.5 wrap-anywhere">
                  <bdi className="block font-mono text-sm">{key.name}</bdi>
                  <p className="text-muted-foreground text-xs">
                    {key.algorithm ? <bdi className="font-mono">{key.algorithm}</bdi> : t("sshKeys.algorithmUnknown")}
                    {" · "}
                    {t(key.encrypted ? "sshKeys.encrypted" : "sshKeys.notEncrypted")}
                    {!privacyMode && key.comment && <>{" · "}<bdi>{key.comment}</bdi></>}
                  </p>
                  {!privacyMode && key.fingerprint && (
                    <bdi className="text-muted-foreground block font-mono text-xs">{key.fingerprint}</bdi>
                  )}
                </div>
                {!privacyMode && (key.publicKey !== null ? (
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={t("sshKeys.copyPublicKeyOf", { name: key.name })}
                    onClick={() => void copyPublicKey(key.publicKey!)}
                  >
                    {t("sshKeys.copyPublicKey")}
                  </Button>
                ) : (
                  <span className="text-muted-foreground text-xs">{t("sshKeys.publicKeyUnknown")}</span>
                ))}
              </li>
            ))}
          </ul>
        )}
      </div>
      <Dialog open={creating} onOpenChange={setCreating}>
        {creating && (
          <NewSshKeyDialogContent
            list={listSshKeys}
            create={createSshKey}
            onClose={() => setCreating(false)}
          />
        )}
      </Dialog>
    </>
  );
}
