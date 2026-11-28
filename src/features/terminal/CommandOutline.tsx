import { MoreHorizontal } from "lucide-react";
import { Tooltip as TooltipPrimitive } from "radix-ui";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/IconButton";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { commandMarkState, type CommandMarkState } from "./command-decorations";
import type { CommandMark } from "./command-marks";
import { filterCommands, useCommandOutlineSource, useOutlineCommands, type CommandOutlineSource } from "./command-outline";
import { CommandMarkMenuItems } from "./CommandMarkMenu";
import { useShellIntegration } from "./shellIntegration";

/** How much of a command's output the hover preview shows. */
const previewLines = 8;

const stateDot: Record<CommandMarkState, string> = {
  running: "bg-primary",
  success: "bg-success",
  failure: "bg-destructive",
  interrupted: "bg-muted-foreground",
};

/** Stable React keys for marks, which carry no id of their own. */
const markKeys = new WeakMap<CommandMark, number>();
let nextMarkKey = 0;
function keyOf(mark: CommandMark): number {
  let key = markKeys.get(mark);
  if (key === undefined) {
    key = nextMarkKey++;
    markKeys.set(mark, key);
  }
  return key;
}

function OutputPreview({ source, mark }: { source: CommandOutlineSource; mark: CommandMark }) {
  const { t } = useTranslation();
  const output = source.marks.outputText(mark, previewLines + 1)?.replace(/\n+$/, "");
  if (!output) return <span className="text-muted-foreground">{t("terminal.commandOutline.noOutput")}</span>;
  const lines = output.split("\n");
  return (
    <pre dir="ltr" className="overflow-hidden font-mono text-xs whitespace-pre">
      {lines.slice(0, previewLines).join("\n")}
      {lines.length > previewLines && <span className="text-muted-foreground">{"\n…"}</span>}
    </pre>
  );
}

/**
 * The commands run in one remote Terminal, newest first: filter by command
 * line, click to jump there, and each row's menu copies or runs it again.
 */
export function CommandOutline({ paneId, previewSide = "left" }: { paneId: string; previewSide?: "left" | "top" }) {
  const { t } = useTranslation();
  const source = useCommandOutlineSource(paneId);
  const { status, atEmptyPrompt } = useShellIntegration(paneId);
  const commands = useOutlineCommands(source);
  const [query, setQuery] = useState("");
  const ran = useRef(false);
  const shown = filterCommands(commands, query);

  let message: string | undefined;
  if (commands.length === 0) {
    message = status === "available" || status === "starting"
      ? t("terminal.commandOutline.empty")
      : t("terminal.commandOutline.needsShellIntegration");
  } else if (shown.length === 0) {
    message = t("terminal.commandOutline.noMatches");
  }

  return (
    <section aria-label={t("terminal.commandOutline.title")} className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 px-2 py-1.5">
        <Input type="search" value={query} onChange={(event) => setQuery(event.target.value)}
          aria-label={t("terminal.commandOutline.filter")} placeholder={t("terminal.commandOutline.filter")}
          autoCapitalize="off" autoCorrect="off" spellCheck={false} className="h-7 px-2 text-xs md:text-xs" />
      </div>
      {message && <p role="status" className="text-muted-foreground px-3 py-2 text-xs">{message}</p>}
      {source && shown.length > 0 && (
        <ul className="min-h-0 flex-1 overflow-auto pb-1">
          {shown.map((mark) => {
            const state = commandMarkState(mark);
            return (
              <li key={keyOf(mark)} className="group hover:bg-accent focus-within:bg-accent flex h-7 items-center pr-1">
                <TooltipPrimitive.Root delayDuration={400}>
                  <TooltipPrimitive.Trigger asChild>
                    <button type="button" onClick={() => source.reveal(mark)}
                      className="focus-visible:ring-ring flex h-full min-w-0 flex-1 items-center gap-2 pl-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset">
                      <span aria-hidden className={cn("size-2 shrink-0 rounded-full", stateDot[state])} />
                      <span dir="ltr" className={cn("min-w-0 flex-1 truncate font-mono text-xs", !mark.commandLine && "text-muted-foreground italic")}>
                        {mark.commandLine || t("terminal.commandOutline.unknownCommand")}
                      </span>
                      {state === "failure" && (
                        <span className="text-destructive shrink-0 font-mono text-xs tabular-nums"
                          title={t("terminal.commandMark.exitCode", { code: mark.exitCode })}>{mark.exitCode}</span>
                      )}
                    </button>
                  </TooltipPrimitive.Trigger>
                  <TooltipPrimitive.Portal>
                    <TooltipPrimitive.Content side={previewSide} align="start" sideOffset={6} collisionPadding={8}
                      className="border-border bg-popover text-popover-foreground z-50 max-w-[min(32rem,calc(100vw-2rem))] rounded-md border px-2 py-1 shadow-sm">
                      <OutputPreview source={source} mark={mark} />
                    </TooltipPrimitive.Content>
                  </TooltipPrimitive.Portal>
                </TooltipPrimitive.Root>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <IconButton label={t("terminal.commandOutline.actions")} tooltipSide="left"
                      className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100">
                      <MoreHorizontal />
                    </IconButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" aria-label={t("terminal.commandMark.menu")}
                    onCloseAutoFocus={(event) => {
                      // Run again hands the keyboard to the Terminal it typed into.
                      if (ran.current) event.preventDefault();
                      ran.current = false;
                    }}>
                    <CommandMarkMenuItems mark={mark} canRerun={atEmptyPrompt} folds={source.marks}
                      output={() => source.marks.outputText(mark)}
                      rerun={(commandLine) => { ran.current = source.rerun(commandLine); }} />
                  </DropdownMenuContent>
                </DropdownMenu>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
