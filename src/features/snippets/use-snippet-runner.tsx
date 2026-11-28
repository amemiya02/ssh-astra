import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { browseModes } from "@/features/terminal/browse-mode";
import { dangersToConfirm, type DangerousCommand } from "@/features/terminal/dangerous-commands";
import { DangerousCommandsQuestion } from "@/features/terminal/DangerousCommands";
import { terminalSetting } from "@/features/terminal/terminal-prefs";
import type { Broadcast } from "@/features/workspace/broadcast";
import { readCommandError } from "@/lib/ipc/connect";
import type { HostId } from "@/lib/ipc/hosts";
import type { Snippet } from "@/lib/ipc/snippets";
import { getSetting } from "@/lib/storage";
import { SnippetPrompt } from "./SnippetDialogs";
import { visibleOnHost } from "./snippet-library";
import { parseSnippet } from "./snippet-template";

type InputTarget = NonNullable<ReturnType<Broadcast["captureInput"]>>;
type Prompt =
  | { snippet: Snippet; target: InputTarget; template: ReturnType<typeof parseSnippet> }
  | { snippet: Snippet; target: InputTarget; text: string; dangers: DangerousCommand[] };

export function useSnippetRunner({ broadcast, paneId, hostId, reportError, onCloseAutoFocus }: {
  broadcast?: Broadcast;
  paneId?: string;
  hostId?: HostId;
  reportError(message: string | null): void;
  onCloseAutoFocus?(event: Event): void;
}) {
  const { t } = useTranslation();
  const [prompt, setPrompt] = useState<Prompt | null>(null);

  const send = useCallback(async (snippet: Snippet, target: InputTarget, text: string) => {
    // A Terminal in browse mode takes no input, and its Broadcast peers get none from it either.
    if (paneId !== undefined && browseModes.isOn(paneId)) {
      reportError(t("terminal.browse.inputBlocked"));
      return;
    }
    try {
      if (!visibleOnHost(snippet, hostId) || !(await target.send(text, snippet.sendEnter))) {
        reportError(t("snippets.terminalUnavailable"));
      }
    } catch (error) {
      reportError(t("snippets.sendFailed", { message: readCommandError(error).message }));
    }
  }, [hostId, paneId, reportError, t]);

  /** Sends the expanded text, or asks first when it holds a dangerous command; returns whether it asks. */
  const review = useCallback((snippet: Snippet, target: InputTarget, text: string): boolean => {
    const dangers = dangersToConfirm(text, {
      recipients: target.recipients(),
      confirm: getSetting(terminalSetting).confirmDangerousCommands,
    });
    if (dangers.length === 0) {
      void send(snippet, target, text);
      return false;
    }
    setPrompt({ snippet, target, text, dangers });
    return true;
  }, [send]);

  /** Returns whether a variable or dangerous-command dialog will take focus. */
  const run = useCallback((snippet: Snippet): boolean => {
    reportError(null);
    if (paneId !== undefined && browseModes.isOn(paneId)) {
      reportError(t("terminal.browse.inputBlocked"));
      return false;
    }
    const target = paneId ? broadcast?.captureInput(paneId) : undefined;
    if (!target || !visibleOnHost(snippet, hostId)) {
      reportError(t("snippets.terminalUnavailable"));
      return false;
    }
    const template = parseSnippet(snippet.command);
    if (template.variables.length > 0) {
      setPrompt({ snippet, template, target });
      return true;
    }
    const expanded = template.expand(new Map());
    return "text" in expanded && review(snippet, target, expanded.text);
  }, [broadcast, hostId, paneId, reportError, review, t]);

  const close = () => setPrompt(null);
  return {
    run,
    dialog: (
      <Dialog open={prompt !== null} onOpenChange={(open) => !open && close()}>
        {prompt && "template" in prompt && <SnippetPrompt
          snippet={prompt.snippet}
          template={prompt.template}
          onCloseAutoFocus={onCloseAutoFocus}
          onCancel={close}
          onRun={(text) => {
            if (!review(prompt.snippet, prompt.target, text)) close();
          }}
        />}
        {prompt && "dangers" in prompt && (
          <DialogContent onCloseAutoFocus={onCloseAutoFocus} showCloseButton={false}
            className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-120">
            <DangerousCommandsQuestion text={prompt.text} dangers={prompt.dangers} recipients={prompt.target.recipients()}
              onBack={close}
              onSend={() => {
                close();
                void send(prompt.snippet, prompt.target, prompt.text);
              }} />
          </DialogContent>
        )}
      </Dialog>
    ),
  };
}
