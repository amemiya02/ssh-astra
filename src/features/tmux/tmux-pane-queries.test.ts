import { Terminal } from "@xterm/xterm";
import { describe, expect, it } from "vitest";
import { ignoreTerminalQueries } from "./tmux-pane-queries";

const queries = "\x1b[c\x1b[>c\x1b[6n\x1b[?6n\x1b[?2004$p\x1bP$qm\x1b\\\x1b]11;?\x07\x1b]4;1;?\x07";

function answers(ignore: boolean): Promise<string[]> {
  const xterm = new Terminal({ allowProposedApi: true });
  const stop = ignore ? ignoreTerminalQueries(xterm) : undefined;
  const sent: string[] = [];
  xterm.onData((data) => sent.push(data));
  return new Promise((resolve) => xterm.write(`${queries}hi`, () => {
    stop?.();
    xterm.dispose();
    resolve(sent);
  }));
}

describe("ignoreTerminalQueries", () => {
  it("leaves a tmux pane's queries unanswered", async () => {
    expect((await answers(false)).length).toBeGreaterThan(0);
    expect(await answers(true)).toEqual([]);
  });
});
