import { X } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { filesSetting, normalizeFileType } from "@/features/files/file-prefs";
import { applicationName, withoutTypeApplication, withTypeApplication } from "@/features/files/open-with";
import { pickApplication } from "@/features/files/pick-application";
import { showToast } from "@/features/toasts/toastStore";
import { commitSetting, getSetting, useSetting } from "@/lib/storage";
import { SettingRow } from "./SettingRow";
import { settingRows } from "./setting-rows";

/** Settings → Files: each file type's own Remote edit application, changed, removed or added. */
export function TypeApplicationsSetting() {
  const { t } = useTranslation();
  const [prefs] = useSetting(filesSetting);
  const [busy, setBusy] = useState(false);
  const [newType, setNewType] = useState("");
  const [invalid, setInvalid] = useState(false);
  const errorId = useId();

  async function update(change: () => Promise<boolean>) {
    setBusy(true);
    try {
      return await change();
    } catch {
      showToast((translate) => translate("settings.files.typeApplications.changeFailed"), "error");
      return false;
    } finally {
      setBusy(false);
    }
  }

  const choose = (type: string) => update(async () => {
    const application = await pickApplication(
      t("settings.files.typeApplications.pickTitle", { type }), t("settings.files.remoteEditApplication.filter"),
    );
    if (application === null) return false;
    await commitSetting(filesSetting, withTypeApplication(getSetting(filesSetting), type, application), true);
    return true;
  });

  async function add() {
    const type = normalizeFileType(newType);
    setInvalid(type === null);
    if (type !== null && await choose(type)) setNewType("");
  }

  return (
    <SettingRow setting={settingRows.typeApplications}>
      <div className="w-80 max-w-full space-y-2">
        {prefs.typeApplications.length === 0 ? (
          <p className="text-muted-foreground text-xs">{t("settings.files.typeApplications.empty")}</p>
        ) : (
          <ul aria-label={t("settings.files.typeApplications.label")} className="space-y-1">
            {prefs.typeApplications.map(({ type, application }) => (
              <li key={type} className="flex min-w-0 items-center gap-2 text-xs">
                <span className="w-16 shrink-0 truncate font-mono" dir="ltr">.{type}</span>
                <span dir="auto" className="text-muted-foreground min-w-0 flex-1 truncate" title={application ?? undefined}>
                  {application === null ? t("settings.files.typeApplications.systemDefault") : applicationName(application)}
                </span>
                <Button size="sm" variant="outline" disabled={busy}
                  aria-label={t("settings.files.typeApplications.changeLabel", { type })} onClick={() => void choose(type)}>
                  {t("settings.files.typeApplications.change")}
                </Button>
                <IconButton label={t("settings.files.typeApplications.remove", { type })} disabled={busy}
                  onClick={() => void update(async () => {
                    await commitSetting(filesSetting, withoutTypeApplication(getSetting(filesSetting), type), true);
                    return true;
                  })}>
                  <X />
                </IconButton>
              </li>
            ))}
          </ul>
        )}
        <form className="flex items-center gap-2" onSubmit={(event) => {
          event.preventDefault();
          void add();
        }}>
          <Input className="h-8 min-w-0 flex-1 text-xs md:text-xs" value={newType}
            aria-label={t("settings.files.typeApplications.typeLabel")}
            placeholder={t("settings.files.typeApplications.typePlaceholder")}
            aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined}
            autoCapitalize="off" autoCorrect="off" spellCheck={false}
            onChange={(event) => {
              setNewType(event.target.value);
              setInvalid(false);
            }} />
          <Button type="submit" size="sm" variant="outline" disabled={busy || newType.trim() === ""}>
            {t("settings.files.typeApplications.add")}
          </Button>
        </form>
        {invalid && <p id={errorId} role="alert" className="text-destructive text-xs">{t("settings.files.typeApplications.invalidType")}</p>}
      </div>
    </SettingRow>
  );
}
