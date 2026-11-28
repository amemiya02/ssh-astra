import { Terminal } from "@xterm/xterm";
import { describe, expect, it } from "vitest";
import { parseTerminalProgress, watchTerminalProgress, type TerminalProgress } from "./terminal-progress";

describe("parseTerminalProgress", () => {
  it.each([
    ["4;1;42", { state: "normal", value: 42 }],
    ["4;1", { state: "normal", value: 0 }],
    ["4;1;250", { state: "normal", value: 100 }],
    ["4;2;80", { state: "error", value: 80 }],
    ["4;2", { state: "error" }],
    ["4;3", { state: "indeterminate" }],
    ["4;3;50", { state: "indeterminate" }],
    ["4;4;10", { state: "paused", value: 10 }],
    ["4;0", null],
    ["4;0;0", null],
  ])("reads OSC 9;%s", (data, expected) => {
    expect(parseTerminalProgress(data)).toEqual(expected);
  });

  it.each(["Build done", "4", "4;", "4;5;10", "4;1;x", "9;/tmp", "4;1;-3"])("leaves %j to other handlers", (data) => {
    expect(parseTerminalProgress(data)).toBeUndefined();
  });
});

describe("watchTerminalProgress", () => {
  it("reports progress sequences in the output and lets notifications through", async () => {
    const terminal = new Terminal({ allowProposedApi: true });
    const reports: (TerminalProgress | null)[] = [];
    const notifications: string[] = [];
    terminal.parser.registerOscHandler(9, (data) => {
      notifications.push(data);
      return true;
    });
    const stop = watchTerminalProgress(terminal, (progress) => reports.push(progress));
    const write = (data: string) => new Promise<void>((resolve) => terminal.write(data, resolve));

    await write("\x1b]9;4;1;30\x07\x1b]9;Hello\x07\x1b]9;4;0\x07");
    stop();
    await write("\x1b]9;4;1;60\x07");

    expect(reports).toEqual([{ state: "normal", value: 30 }, null]);
    expect(notifications).toEqual(["Hello", "4;1;60"]);
    terminal.dispose();
  });
});
