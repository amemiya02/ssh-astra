import type { HostId } from "@/lib/ipc/hosts";
import type { PathLinkTarget } from "@/features/terminal/xterm-path-links";
import type { FileBrowsers } from "./fileBrowsers";

/**
 * A path link clicked in a remote Terminal: shown in the pane's File panel
 * (opening the dock with `showPanel`), or with `edit` a file is opened for
 * Remote edit instead.
 */
export function openPathInFilePanel(
  browsers: Pick<FileBrowsers, "find" | "get">,
  pane: { paneId: string; hostId: HostId },
  target: PathLinkTarget,
  edit: boolean,
  showPanel: () => void,
): Promise<void> {
  const store = browsers.find(pane.paneId) ?? browsers.get(pane.paneId, pane.hostId);
  if (edit && target.kind === "file") return store.getState().editPath(target.path, target.size);
  showPanel();
  return store.getState().locate(target.path, target.kind);
}
