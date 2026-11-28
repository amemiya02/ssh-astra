import { refuseBrowseInput } from "@/features/terminal/browse-mode";
import { quoteRemotePaths } from "@/features/terminal/dropped-paths";
import { paneTypings, type PaneTyped, type PaneTypings } from "@/features/terminal/pane-typing";
import { showToast } from "@/features/toasts/toastStore";

/** How typing a path into a File panel's Terminal went; `unquotable`: a name the shell cannot read back literally. */
export type TerminalPathOutcome = PaneTyped | "unquotable";

/**
 * Types `paths` (absolute) into the pane's Terminal at the cursor, quoted as dropped files are,
 * plus a space so whatever is typed next is a word of its own. Never Enter.
 */
export function insertPathsInTerminal(typings: PaneTypings, paneId: string, paths: readonly string[]): TerminalPathOutcome {
  const typing = typings.get(paneId);
  if (!typing) return "refused";
  const text = quoteRemotePaths(paths);
  return text === null ? "unquotable" : typing.insert(`${text} `);
}

/** Takes the pane's Terminal to `directory` with `cd`, run only at an empty prompt. */
export function cdInTerminal(typings: PaneTypings, paneId: string, directory: string): TerminalPathOutcome {
  const typing = typings.get(paneId);
  if (!typing) return "refused";
  const path = quoteRemotePaths([directory]);
  return path === null ? "unquotable" : typing.command(`cd ${path}`);
}

/** Says why nothing was typed; `notRun` also says a `cd` was typed but waits for Enter. */
function report(outcome: TerminalPathOutcome, notRun = false) {
  if (outcome === "browse") refuseBrowseInput();
  else if (outcome === "refused") showToast((t) => t("files.terminal.refused"), "error");
  else if (outcome === "unquotable") showToast((t) => t("files.terminal.unquotable"), "error");
  else if (outcome === "typed" && notRun) showToast((t) => t("files.terminal.cdNotRun"));
}

/** What a File panel does with its own Terminal pane. */
export interface FileTerminal {
  insertPaths(paths: string[]): void;
  cd(directory: string): void;
}

/** The File panel of `paneId` and its Terminal, saying how it went when it did not just work. */
export function fileTerminal(paneId: string, typings: PaneTypings = paneTypings): FileTerminal {
  return {
    insertPaths: (paths) => report(insertPathsInTerminal(typings, paneId, paths)),
    cd: (directory) => report(cdInTerminal(typings, paneId, directory), true),
  };
}
