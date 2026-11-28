import { useContext, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useResolvedShortcuts } from "@/features/workspace/shortcut-settings";
import {
  captureGlobalShortcut,
  capturedShortcutLabel,
  currentPlatform,
  parseGlobalShortcut,
  shortcutsUnderGlobal,
  type CapturedStroke,
  type GlobalShortcutIssue,
} from "@/features/workspace/shortcuts";
import { ShortcutCaptureContext } from "@/features/workspace/use-workspace-shortcuts";
import { commitSetting, defineSection, useSetting } from "@/lib/storage";
import { SettingRow } from "./SettingRow";
import { settingRows } from "./setting-rows";

/** Written by the core (`global_hotkey.rs`): `unavailable` until it answers, so a plain browser never records. */
type GlobalHotkeyStatus = "off" | "active" | "taken" | "wayland" | "unavailable";

const statuses: readonly GlobalHotkeyStatus[] = ["off", "active", "taken", "wayland", "unavailable"];

interface GlobalHotkey {
  shortcut: CapturedStroke | null;
  status: GlobalHotkeyStatus;
}

/** One per machine: the core registers the saved keys at startup and on every change. */
const globalHotkeySetting = defineSection<GlobalHotkey>("globalHotkey", { shortcut: null, status: "unavailable" }, (raw) => {
  const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const status = statuses.find((known) => known === value.status) ?? "unavailable";
  return { shortcut: parseGlobalShortcut(value.shortcut), status };
});

/**
 * The global hotkey, above the in-app shortcut rows it is unlike: it fires in every app,
 * takes one chord only, and the system or another app can refuse it.
 */
export function GlobalHotkeySetting() {
  const { t, i18n } = useTranslation();
  const context = useContext(ShortcutCaptureContext);
  const platform = context?.platform ?? currentPlatform();
  const shortcuts = useResolvedShortcuts(platform);
  const [hotkey] = useSetting(globalHotkeySetting);
  const chordId = useId();
  const recordButton = useRef<HTMLButtonElement>(null);
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<GlobalShortcutIssue | { taken: CapturedStroke } | "failed">();

  async function save(shortcut: CapturedStroke | null) {
    setBusy(true);
    setProblem(undefined);
    try {
      await commitSetting(globalHotkeySetting, { ...hotkey, shortcut });
    } catch (error) {
      const taken = shortcut && error && typeof error === "object" && "kind" in error && error.kind === "hotkeyTaken";
      setProblem(taken ? { taken: shortcut } : "failed");
    } finally {
      setBusy(false);
    }
  }

  useLayoutEffect(() => {
    const target = recordButton.current;
    if (!recording || !context || !target) return;
    return context.registerCapture(target, (event) => {
      if (event.key === "Escape" && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
        setRecording(false);
        return;
      }
      const result = captureGlobalShortcut(event);
      if (!result) return;
      if ("issue" in result) {
        setProblem(result.issue);
        return;
      }
      setRecording(false);
      void save(result.chord);
    });
  });

  const { status } = hotkey;
  if (status === "wayland" || status === "unavailable") {
    return <SettingRow setting={settingRows.globalHotkey} description={t(`settings.globalHotkey.${status}`)} />;
  }

  const label = hotkey.shortcut && capturedShortcutLabel(hotkey.shortcut, platform);
  const underApp = status === "active" && hotkey.shortcut ? shortcutsUnderGlobal(hotkey.shortcut, shortcuts) : [];
  const message = problemText(problem ?? (status === "taken" && hotkey.shortcut ? { taken: hotkey.shortcut } : undefined));

  function problemText(shown: typeof problem): string | undefined {
    if (!shown) return undefined;
    if (typeof shown === "object") return t("settings.globalHotkey.taken", { keys: capturedShortcutLabel(shown.taken, platform) });
    if (shown === "unsupportedKey") return t("settings.shortcuts.unsupportedKey");
    return t(`settings.globalHotkey.${shown}`);
  }

  return (
    <div>
      <SettingRow setting={settingRows.globalHotkey}>
        <div className="flex flex-wrap items-center gap-1">
          <Button
            ref={recordButton}
            variant="outline"
            size="sm"
            disabled={!context || busy}
            aria-label={t("settings.globalHotkey.edit")}
            aria-describedby={chordId}
            aria-pressed={recording}
            onClick={(event) => {
              event.currentTarget.focus();
              setProblem(undefined);
              setRecording(!recording);
            }}
            onBlur={() => setRecording(false)}
          >
            <span id={chordId} aria-live="polite">
              {recording ? t("settings.globalHotkey.recording") : label ?? t("settings.globalHotkey.unassigned")}
            </span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            aria-label={t("settings.globalHotkey.clearLabel")}
            disabled={!hotkey.shortcut || busy}
            onClick={() => {
              recordButton.current?.focus();
              void save(null);
            }}
          >
            {t("settings.globalHotkey.clear")}
          </Button>
        </div>
      </SettingRow>
      {message && <p role="alert" className="text-destructive pb-3 text-xs">{message}</p>}
      {underApp.length > 0 && (
        <p className="text-muted-foreground pb-3 text-xs">
          {t("settings.globalHotkey.underApp", {
            action: new Intl.ListFormat(i18n.resolvedLanguage).format(
              underApp.map((name) => t(`settings.shortcuts.actions.${name}`)),
            ),
          })}
        </p>
      )}
    </div>
  );
}
