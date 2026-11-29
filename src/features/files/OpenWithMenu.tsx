import { AppWindow } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ContextMenuCheckboxItem,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu";
import { showToast } from "@/features/toasts/toastStore";
import { commitSetting, getSetting, useSetting } from "@/lib/storage";
import { filesSetting } from "./file-prefs";
import { chosenApplications, fileType, withoutTypeApplication, withTypeApplication } from "./open-with";
import { pickApplication } from "./pick-application";

/**
 * A remote file row's "Open with" submenu: the system default, the applications already chosen in
 * Settings, or another one; with "always" checked the choice becomes its type's application.
 */
export function OpenWithMenu({ name, onOpen }: { name: string; onOpen(application: string | null): void }) {
  const { t } = useTranslation();
  const [prefs] = useSetting(filesSetting);
  const [always, setAlways] = useState(false);
  const type = fileType(name);
  const hasRule = type !== null && prefs.typeApplications.some((rule) => rule.type === type);

  // Runs after the menu closed (and this component unmounted), so it reads nothing from state.
  async function open(application: string | null, keep: boolean) {
    if (keep && type !== null) {
      try {
        await commitSetting(filesSetting, withTypeApplication(getSetting(filesSetting), type, application), true);
      } catch {
        showToast((translate) => translate("files.openWith.saveFailed", { type }), "error");
      }
    }
    onOpen(application);
  }

  async function choose(keep: boolean) {
    const application = await pickApplication(
      t("files.openWith.pickTitle", { name }), t("settings.files.remoteEditApplication.filter"),
    ).catch(() => null);
    if (application !== null) await open(application, keep);
  }

  async function backToDefault() {
    if (type === null) return;
    try {
      await commitSetting(filesSetting, withoutTypeApplication(getSetting(filesSetting), type), true);
    } catch {
      showToast((translate) => translate("files.openWith.saveFailed", { type }), "error");
    }
  }

  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger>
        <AppWindow />
        {t("files.openWith.label")}
      </ContextMenuSubTrigger>
      <ContextMenuSubContent className="max-w-72">
        <ContextMenuItem onSelect={() => void open(null, always)}>{t("files.openWith.systemDefault")}</ContextMenuItem>
        {chosenApplications(prefs).map(({ application, name: appName }) => (
          <ContextMenuItem key={application} title={application} onSelect={() => void open(application, always)}>
            <span className="truncate">{appName}</span>
          </ContextMenuItem>
        ))}
        <ContextMenuItem onSelect={() => void choose(always)}>{t("files.openWith.choose")}</ContextMenuItem>
        {type !== null && (
          <>
            <ContextMenuSeparator />
            <ContextMenuCheckboxItem
              checked={always}
              onCheckedChange={(checked) => setAlways(checked === true)}
              // Keeps the menu open: the box only says what choosing an application does.
              onSelect={(event) => event.preventDefault()}
            >
              {t("files.openWith.always", { type })}
            </ContextMenuCheckboxItem>
            {hasRule && (
              <ContextMenuItem onSelect={() => void backToDefault()}>{t("files.openWith.useDefault", { type })}</ContextMenuItem>
            )}
          </>
        )}
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}
