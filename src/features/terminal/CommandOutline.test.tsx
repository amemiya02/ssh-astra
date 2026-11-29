import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, expect, it } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { startI18n } from "@/i18n";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import { setSetting } from "@/lib/storage";
import { commandOutlines, type CommandOutlineSource } from "./command-outline";
import type { CommandMark } from "./command-marks";
import { CommandMarkTooltip } from "./CommandMarkTooltip";
import { CommandOutline } from "./CommandOutline";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
});

afterEach(() => setSetting(privacyModeSetting, false));

const mark: CommandMark = { line: 1, commandLine: "ping 10.9.8.7", trusted: true, startedAt: 1, endedAt: 2, exitCode: 0 };

function source(commands: CommandMark[]): CommandOutlineSource {
  return {
    marks: {
      commands: () => commands,
      subscribe: () => () => {},
      outputText: () => undefined,
      canFold: () => false,
      folded: () => undefined,
      fold: () => false,
      unfold: () => false,
      foldAll: () => false,
      unfoldAll: () => false,
      screenText: () => "",
    },
    reveal: () => true,
    rerun: () => false,
    rerunCommand: () => false,
  };
}

function rendered(node: React.ReactNode): string {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  act(() => root.render(<TooltipProvider>{node}</TooltipProvider>));
  const text = container.textContent!;
  act(() => root.unmount());
  container.remove();
  return text;
}

const standIn = /^ping (192\.0\.2|198\.51\.100|203\.0\.113)\.\d+/;

it("shows command lines in the Command outline and mark tooltips with stand-in addresses in privacy mode", () => {
  const unregister = commandOutlines.register("outline-pane", source([mark]));
  try {
    expect(rendered(<CommandOutline paneId="outline-pane" />)).toContain("ping 10.9.8.7");
    expect(rendered(<CommandMarkTooltip mark={mark} left={0} top={0} />)).toContain("ping 10.9.8.7");

    setSetting(privacyModeSetting, true);
    const outline = rendered(<CommandOutline paneId="outline-pane" />);
    expect(outline).not.toContain("10.9.8.7");
    expect(outline).toMatch(/ping (192\.0\.2|198\.51\.100|203\.0\.113)\.\d+/);
    const tooltip = rendered(<CommandMarkTooltip mark={mark} left={0} top={0} />);
    expect(tooltip).not.toContain("10.9.8.7");
    expect(tooltip).toMatch(standIn);
  } finally {
    unregister();
  }
});
