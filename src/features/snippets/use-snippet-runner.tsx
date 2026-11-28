import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { browseModes } from "@/features/terminal/browse-mode";
import { dangersToConfirm, type DangerousCommand } from "@/features/terminal/dangerous-commands";
import { DangerousCommandsQuestion } from "@/features/terminal/DangerousCommands";
import { terminalSetting } from "@/features/terminal/terminal-prefs";
import { startSnippetStepRun } from "@/features/terminal/timed-send-runs";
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
import { isMultiStep, parseSteps, type StepsExpansion } from "./snippet-steps";
import { maskSecrets, parseSnippet, snippetDate, type SecretRange, type SnippetContext } from "./snippet-template";

type InputTarget = NonNullable<ReturnType<Broadcast["captureInput"]>>;
type Template = ReturnType<typeof parseSnippet> | ReturnType<typeof parseSteps>;
/** A plain Snippet's text, or a multi-step one's text steps joined with its expanded steps. */
type Expanded = { text: string; secrets: SecretRange[]; steps?: StepsExpansion["steps"] };
type Prompt =
  | { snippet: Snippet; target: InputTarget; template: Template; shell: SnippetShell; context: SnippetContext }
  | { snippet: Snippet; target: InputTarget; expanded: Expanded; dangers: DangerousCommand[] };

/** One set of quoting rules for every recipient: theirs when they agree, else the form bash, zsh and fish share. */
function recipientsShell(target: InputTarget): SnippetShell {
  const [first, ...others] = target.shells().map(snippetShell);
  return first && others.every((shell) => shell === first) ? first : "unknown";
}

/** The Terminals a run types into: a multi-step Snippet's goes to the focused one only. */
const recipientCount = (snippet: Snippet, target: InputTarget) => isMultiStep(snippet) ? 1 : target.recipients();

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

  const send = useCallback(async (snippet: Snippet, target: InputTarget, { text, steps }: Expanded) => {
    // A Terminal in browse mode takes no input, and its Broadcast peers get none from it either.
    if (paneId !== undefined && browseModes.isOn(paneId)) {
      reportError(t("terminal.browse.inputBlocked"));
      return;
    }
    if (steps) {
      // Steps go to this Terminal's own shell only, never through Broadcast.
      if (!broadcast || paneId === undefined || !visibleOnHost(snippet, hostId) ||
        !startSnippetStepRun({ broadcast, paneId, name: snippet.name, steps })) {
        reportError(t("snippets.terminalUnavailable"));
      }
      return;
    }
    try {
      if (!visibleOnHost(snippet, hostId) || !(await target.send(text, snippet.sendEnter))) {
        reportError(t("snippets.terminalUnavailable"));
      }
    } catch (error) {
      reportError(t("snippets.sendFailed", { message: readCommandError(error).message }));
    }
  }, [broadcast, hostId, paneId, reportError, t]);

  /**
   * Sends the expansion, or asks first when it holds a dangerous command (in any step, before the
   * first is typed); returns whether it asks.
   */
  const review = useCallback((snippet: Snippet, target: InputTarget, expanded: Expanded): boolean => {
    const dangers = dangersToConfirm(expanded.text, {
      recipients: recipientCount(snippet, target),
      confirm: getSetting(terminalSetting).confirmDangerousCommands,
    });
    if (dangers.length === 0) {
      void send(snippet, target, expanded);
      return false;
    }
    setPrompt({ snippet, target, expanded, dangers });
    return true;
  }, [send]);

  /** Asks for what the template needs, or expands it at once; returns whether a dialog opens. */
  const proceed = useCallback((snippet: Snippet, target: InputTarget, template: Template, context: SnippetContext): boolean => {
    const shell = isMultiStep(snippet) ? snippetShell(target.details().shell) : recipientsShell(target);
    if (template.fields(context).length > 0) {
      setPrompt({ snippet, template, target, shell, context });
      return true;
    }
    const expanded = template.expand(new Map(), { shell, context });
    if ("unsafe" in expanded) {
      reportError(t("snippets.unsafeValue", { name: fieldLabel(expanded.unsafe[0]!) }));
      return false;
    }
    return "text" in expanded && review(snippet, target, expanded);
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
    const template = isMultiStep(snippet) ? parseSteps(snippet.steps!) : parseSnippet(snippet.command);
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
  const masked = prompt && "dangers" in prompt ? maskSecrets(prompt.expanded.text, prompt.expanded.secrets, prompt.dangers) : null;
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
          onRun={(expanded) => {
            if (!review(prompt.snippet, prompt.target, expanded)) close();
          }}
        />}
        {prompt && "dangers" in prompt && masked && (
          <DialogContent onCloseAutoFocus={onCloseAutoFocus} showCloseButton={false}
            className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-120">
            <DangerousCommandsQuestion text={masked.text} dangers={masked.dangers}
              recipients={recipientCount(prompt.snippet, prompt.target)}
              onBack={close}
              onSend={() => {
                close();
                void send(prompt.snippet, prompt.target, prompt.expanded);
              }} />
          </DialogContent>
        )}
      </Dialog>
    ),
  };
}
