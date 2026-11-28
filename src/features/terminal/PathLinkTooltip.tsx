import { useTranslation } from "react-i18next";
import type { PathLinkTarget } from "./xterm-path-links";

/** Under the pointer's path link: the path it found and what a click and a modified click do. */
export function PathLinkTooltip({ target, remote, mac }: { target: PathLinkTarget; remote: boolean; mac: boolean }) {
  const { t } = useTranslation();
  const modifier = mac ? "⌘" : "Ctrl";
  const click = t(remote ? "terminal.pathLink.show" : "terminal.pathLink.reveal");
  const modified = remote
    ? target.kind === "file" && t("terminal.pathLink.edit", { modifier })
    : t("terminal.pathLink.open", { modifier });
  return (
    <div
      role="tooltip"
      className="pointer-events-none absolute inset-x-3 bottom-2 z-10 w-fit max-w-full rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-sm"
    >
      <span dir="ltr" className="wrap-anywhere font-mono">{target.path}</span>
      <span className="text-muted-foreground"> · {click}{modified && ` · ${modified}`}</span>
    </div>
  );
}
