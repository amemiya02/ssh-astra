import { Terminal } from "@xterm/xterm";
import { describe, expect, it } from "vitest";
import { restoringScreen } from "@/features/workspace/tab-window-move";
import { writeQuietly } from "./tmux-pane-history";

describe("a tmux pane's history", () => {
  it("is written as a restored screen, the output around it as output", async () => {
    const xterm = new Terminal({ allowProposedApi: true });
    const quiet: [string, boolean][] = [];
    // A clipboard write (OSC 52) in each piece, noting whether the screen was restoring then.
    xterm.parser.registerOscHandler(52, (data) => {
      quiet.push([data, restoringScreen(xterm)]);
      return true;
    });
    const osc = (text: string) => `\x1b]52;c;${btoa(text)}\x07`;
    const text = (data: string) => new TextEncoder().encode(data);

    xterm.write(osc("before"));
    let written = false;
    writeQuietly(xterm, text(osc("history")), () => { written = true; });
    xterm.write(osc("after"));
    await new Promise<void>((resolve) => xterm.write("", resolve));

    expect(quiet).toEqual([[`c;${btoa("before")}`, false], [`c;${btoa("history")}`, true], [`c;${btoa("after")}`, false]]);
    expect(written).toBe(true);
    xterm.dispose();
  });
});
