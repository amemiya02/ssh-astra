import { useTranslation } from "react-i18next";
import { linkModifier } from "./link-click";
import { useTerminalPrefs } from "./terminal-prefs-context";
import type { PathLinkTarget } from "./xterm-path-links";

/** Under the pointer's path link: the path it found and what its click and alternate click do (`linkClick`). */
export function PathLinkTooltip({ target, remote, mac }: { target: PathLinkTarget; remote: boolean; mac: boolean }) {
  const { t } = useTranslation();
  const { prefs } = useTerminalPrefs();
  const needsModifier = prefs.linkOpen === "modifierClick";
  const mainClick = needsModifier
    ? t("terminal.link.modifierClick", { modifier: linkModifier(mac) })
    : t("terminal.link.click");
  const alternateClick = t("terminal.link.modifierClick", { modifier: linkModifier(mac, needsModifier) });
  const click = t(remote ? "terminal.pathLink.show" : "terminal.pathLink.reveal", { click: mainClick });
  const alternate = remote
    ? target.kind === "file" && t("terminal.pathLink.edit", { click: alternateClick })
    : t("terminal.pathLink.open", { click: alternateClick });
  return (
    <div
      role="tooltip"
      className="pointer-events-none absolute inset-x-3 bottom-2 z-10 w-fit max-w-full rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-overlay"
    >
      <span dir="ltr" className="wrap-anywhere font-mono">{target.path}</span>
      <span className="text-muted-foreground"> · {click}{alternate && ` · ${alternate}`}</span>
    </div>
  );
}
