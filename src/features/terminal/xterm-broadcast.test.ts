import { Terminal } from "@xterm/xterm";
import { afterEach, expect, it } from "vitest";
import { createBroadcast } from "@/features/workspace/broadcast";
import { quietScreen } from "@/features/workspace/tab-window-move";
import { registerBroadcastWriter } from "./xterm-broadcast";

const terminals: Terminal[] = [];
afterEach(() => terminals.splice(0).forEach((terminal) => terminal.dispose()));

function screen() {
  const terminal = new Terminal({ cols: 40, rows: 5, allowProposedApi: true });
  terminals.push(terminal);
  return terminal;
}
const write = (terminal: Terminal, data: string) => new Promise<void>((resolve) => terminal.write(data, resolve));

function setUp() {
  const broadcast = createBroadcast();
  const source = screen();
  const peer = screen();
  const typed = { source: [] as string[], peer: [] as string[] };
  broadcast.updateWorkspace("source", ["tab"], ["source", "peer"]);
  registerBroadcastWriter(broadcast, source, { tabId: "tab", paneId: "source", write: (data) => void typed.source.push(data) });
  registerBroadcastWriter(broadcast, peer, { tabId: "tab", paneId: "peer", write: (data) => void typed.peer.push(data) });
  return { broadcast, source, peer, typed };
}

it("pauses Broadcast when a recipient's screen asks for a password, and goes on once the user resumes it", async () => {
  const { broadcast, peer, typed } = setUp();
  broadcast.toggle("tab", "tab");
  broadcast.capture("source")!.send("sudo true\r");
  expect(typed.peer).toEqual(["sudo true\r"]);

  await write(peer, "sudo true\r\n[sudo] password for tester: ");
  expect(broadcast.store.getState().paused).toEqual({ paneId: "peer" });
  // Keys now reach the focused Terminal only.
  expect(broadcast.capture("source")).toBeUndefined();
  expect(broadcast.captureInput("source")!.recipients()).toBe(1);

  await write(peer, "\r\n");
  broadcast.resume();
  expect(broadcast.store.getState().paused).toBeNull();
  broadcast.capture("source")!.send("ls\r");
  expect(typed.peer).toEqual(["sudo true\r", "ls\r"]);
});

it("does not pause again for the prompt it was resumed over, but does for the next one", async () => {
  const { broadcast, source, typed } = setUp();
  broadcast.toggle("tab", "tab");
  await write(source, "Password: ");
  expect(broadcast.store.getState().paused).toEqual({ paneId: "source" });

  broadcast.resume();
  await write(source, "");
  expect(broadcast.store.getState().paused).toBeNull();
  broadcast.capture("source")!.send("x");
  expect(typed.peer).toEqual(["x"]);

  await write(source, "\r\nSorry, try again.\r\nPassword: ");
  expect(broadcast.store.getState().paused).toEqual({ paneId: "source" });
});

it("pauses at once when Broadcast starts over a screen that asks for a password", async () => {
  const { broadcast, peer } = setUp();
  await write(peer, "Enter passphrase for key '/home/tester/.ssh/id_ed25519': ");
  expect(broadcast.store.getState().paused).toBeNull();
  broadcast.toggle("window", "tab");
  expect(broadcast.store.getState().paused).toEqual({ paneId: "peer" });
});

it("reads a prompt that wrapped onto the cursor's row", async () => {
  const { broadcast, peer } = setUp();
  broadcast.toggle("tab", "tab");
  await write(peer, "Enter passphrase for key '/home/tester/.ssh/id_ed25519': ");
  expect(broadcast.store.getState().paused).toEqual({ paneId: "peer" });
});

it("ignores a password prompt in a restored screen and on a full-screen program's screen", async () => {
  const { broadcast, peer } = setUp();
  broadcast.toggle("tab", "tab");
  const done = quietScreen(peer);
  await write(peer, "Password: ");
  done();
  expect(broadcast.store.getState().paused).toBeNull();

  await write(peer, "\x1b[?1049h\x1b[HPassword: ");
  expect(broadcast.store.getState().paused).toBeNull();
});

it("never pauses while Broadcast is off, or for a Terminal outside it", async () => {
  const { broadcast, peer } = setUp();
  await write(peer, "Password: ");
  expect(broadcast.store.getState().paused).toBeNull();

  const other = screen();
  broadcast.updateWorkspace("source", ["tab", "other"], ["source", "peer", "elsewhere"]);
  registerBroadcastWriter(broadcast, other, { tabId: "other", paneId: "elsewhere", write: () => undefined });
  await write(peer, "\r\n");
  broadcast.toggle("tab", "tab");
  await write(other, "Password: ");
  expect(broadcast.store.getState().paused).toBeNull();
});
