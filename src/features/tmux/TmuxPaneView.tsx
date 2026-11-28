import type { Terminal as XTerm } from "@xterm/xterm";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { XtermView, type TerminalBrowse } from "@/features/terminal/XtermView";
import type { Pane } from "@/features/workspace/tabs";
import { ignoreTerminalQueries } from "./tmux-pane-queries";
import { tmuxViews } from "./tmux-view";

/**
 * A tmux pane in tmux view: an `XtermView` of tmux's size for the pane, drawing what the pane
 * prints and typing into it through tmux. Scrolling, find, copy, links and browse mode are the
 * app's own; everything that types for the app or reads a shell (Broadcast, Snippets, Triggers,
 * Shell integration, Command marks, Local echo, In-terminal transfer, saved screens) is not here.
 */
export function TmuxPaneView({ pane, active, visible }: {
  pane: Extract<Pane, { kind: "tmux-pane" }>;
  active: boolean;
  visible: boolean;
}) {
  const { t } = useTranslation();
  const { view, tmuxPane, cols, rows } = pane;
  const size = useMemo(() => ({ cols, rows }), [cols, rows]);
  const attach = useCallback((xterm: XTerm, _links: unknown, browse: TerminalBrowse) => {
    const tmux = tmuxViews.get(view);
    if (!tmux) return () => undefined;
    const stopQueries = ignoreTerminalQueries(xterm);
    const detach = tmux.attach(tmuxPane, { write: (data, done) => xterm.write(data, done) });
    const onData = xterm.onData((data) => {
      if (!browse.active) tmux.type(tmuxPane, data);
    });
    return () => {
      onData.dispose();
      detach();
      stopQueries();
    };
  }, [view, tmuxPane]);
  return (
    <XtermView
      label={t("terminal.tmuxView.paneLabel", { pane: tmuxPane })}
      active={active}
      visible={visible}
      colorScheme={pane.host.terminalScheme}
      fixedSize={size}
      attach={attach}
    />
  );
}
