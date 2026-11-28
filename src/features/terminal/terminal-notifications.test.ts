import { Terminal } from "@xterm/xterm";
import { expect, it } from "vitest";
import { restoreTerminalScreen } from "@/features/workspace/tab-window-move";
import { watchTerminalBell, watchTerminalNotifications } from "./terminal-notifications";
import { watchTerminalProgress } from "./terminal-progress";

it("reads Terminal program notifications from the xterm output stream", async () => {
  const terminal = new Terminal({ allowProposedApi: true });
  const messages: string[] = [];
  const stop = watchTerminalNotifications(terminal, (body) => messages.push(body));
  const write = (data: string) => new Promise<void>((resolve) => terminal.write(data, resolve));
  try {
    await write("\x1b]9;Build");
    await write(" complete\x07\x1b]777;notify;Tests;Passed; 12 checks\x1b\\");
    await write("\x1b]777;other;Ignored;Ignored\x07");
    await write("\x1b]9;4;1;50\x07\x1b]9;9;/private/path\x07");
    await write("\x1b]9;  \x07");
    expect(messages).toEqual(["Build complete", "Tests\nPassed; 12 checks"]);
    stop();
    await write("\x1b]9;After detach\x07");
    expect(messages).toHaveLength(2);
  } finally {
    terminal.dispose();
  }
});

it("does nothing for the notifications, progress and bells in a restored screen, then follows the output after it", async () => {
  const terminal = new Terminal({ cols: 30, rows: 5, allowProposedApi: true });
  const effects: string[] = [];
  const stops = [
    watchTerminalNotifications(terminal, (body) => effects.push(`notify ${body}`)),
    watchTerminalProgress(terminal, (progress) => effects.push(`progress ${progress?.state}`)),
    watchTerminalBell(terminal, () => effects.push("bell")),
  ];
  const sequences = (text: string) =>
    `${text}\x1b]9;${text}\x07\x1b]777;notify;${text};body\x07\x1b]9;4;1;50\x07\x07`;
  try {
    await restoreTerminalScreen(terminal, {
      grid: { cols: 30, rows: 5 }, screen: sequences("restored"), scrollOffset: 0,
    }, new AbortController().signal);
    expect(effects).toEqual([]);

    await new Promise<void>((resolve) => terminal.write(sequences("live"), resolve));
    expect(effects).toEqual(["notify live", "notify live\nbody", "progress normal", "bell"]);
  } finally {
    stops.forEach((stop) => stop());
    terminal.dispose();
  }
});
