import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { browseModes } from "@/features/terminal/browse-mode";
import { dangersToConfirm, type DangerousCommand } from "@/features/terminal/dangerous-commands";
import { DangerousCommandsQuestion } from "@/features/terminal/DangerousCommands";
import { terminalSetting } from "@/features/terminal/terminal-prefs";
import type { Broadcast } from "@/features/workspace/broadcast";
import { readCommandError } from "@/lib/ipc/connect";
import type { Host, HostId } from "@/lib/ipc/hosts";
import type { Snippet } from "@/lib/ipc/snippets";
import { readClipboardText } from "@/lib/ipc/system";
import { getSetting } from "@/lib/storage";
import { SnippetPrompt } from "./SnippetDialogs";
import { useFieldLabel } from "./snippet-field-label";
import { snippetShell, type SnippetShell } from "./snippet-escape";
import { visibleOnHost } from "./snippet-library";
import { maskSecrets, parseSnippet, snippetDate, type SecretRange, type SnippetContext } from "./snippet-template";

type InputTarget = NonNullable<ReturnType<Broadcast["captureInput"]>>;
type Template = ReturnType<typeof parseSnippet>;
type Prompt =
  | { snippet: Snippet; target: InputTarget; template: Template; shell: SnippetShell; context: SnippetContext }
  | { snippet: Snippet; target: InputTarget; text: string; secrets: SecretRange[]; dangers: DangerousCommand[] };

/** One set of quoting rules for every recipient: theirs when they agree, else the form bash, zsh and fish share. */
function recipientsShell(target: InputTarget): SnippetShell {
  const [first, ...others] = target.shells().map(snippetShell);
  return first && others.every((shell) => shell === first) ? first : "unknown";
}

export function useSnippetRunner({ broadcast, paneId, hostId, host, reportError, onCloseAutoFocus }: {
  broadcast?: Broadcast;
  paneId?: string;
  hostId?: HostId;
  /** The focused remote Terminal's Host, for `${@address}` and `${@user}`. */
  host?: Pick<Host, "address" | "user">;
  reportError(message: string | null): void;
  onCloseAutoFocus?(event: Event): void;
}) {
  const { t } = useTranslation();
  const fieldLabel = useFieldLabel();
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
  const review = useCallback((snippet: Snippet, target: InputTarget, text: string, secrets: SecretRange[]): boolean => {
    const dangers = dangersToConfirm(text, {
      recipients: target.recipients(),
      confirm: getSetting(terminalSetting).confirmDangerousCommands,
    });
    if (dangers.length === 0) {
      void send(snippet, target, text);
      return false;
    }
    setPrompt({ snippet, target, text, secrets, dangers });
    return true;
  }, [send]);

  /** Asks for what the template needs, or expands it at once; returns whether a dialog opens. */
  const proceed = useCallback((snippet: Snippet, target: InputTarget, template: Template, context: SnippetContext): boolean => {
    const shell = recipientsShell(target);
    if (template.fields(context).length > 0) {
      setPrompt({ snippet, template, target, shell, context });
      return true;
    }
    const expanded = template.expand(new Map(), { shell, context });
    if ("unsafe" in expanded) {
      reportError(t("snippets.unsafeValue", { name: fieldLabel(expanded.unsafe[0]!) }));
      return false;
    }
    return "text" in expanded && review(snippet, target, expanded.text, expanded.secrets);
  }, [fieldLabel, reportError, review, t]);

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
    const details = target.details();
    const context: SnippetContext = {
      address: host?.address, user: host?.user, cwd: details.cwd?.(), selection: details.selection?.(), ...snippetDate(new Date()),
    };
    // The clipboard is read only for a Snippet that uses it.
    if (!template.uses("clipboard")) return proceed(snippet, target, template, context);
    void readClipboardText().catch(() => "").then((clipboard) => proceed(snippet, target, template, { ...context, clipboard }));
    return template.fields(context).length > 0;
  }, [broadcast, host, hostId, paneId, proceed, reportError, t]);

  const close = () => setPrompt(null);
  const masked = prompt && "dangers" in prompt ? maskSecrets(prompt.text, prompt.secrets, prompt.dangers) : null;
  return {
    run,
    dialog: (
      <Dialog open={prompt !== null} onOpenChange={(open) => !open && close()}>
        {prompt && "template" in prompt && <SnippetPrompt
          snippet={prompt.snippet}
          template={prompt.template}
          shell={prompt.shell}
          context={prompt.context}
          onCloseAutoFocus={onCloseAutoFocus}
          onCancel={close}
          onRun={({ text, secrets }) => {
            if (!review(prompt.snippet, prompt.target, text, secrets)) close();
          }}
        />}
        {prompt && "dangers" in prompt && masked && (
          <DialogContent onCloseAutoFocus={onCloseAutoFocus} showCloseButton={false}
            className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-120">
            <DangerousCommandsQuestion text={masked.text} dangers={masked.dangers} recipients={prompt.target.recipients()}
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
