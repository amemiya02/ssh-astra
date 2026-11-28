import { expect, it, vi } from "vitest";
import { createBroadcast, isBroadcastRecipient, leftBroadcast } from "./broadcast";

it("keeps a Terminal whose shell came back out of the running Broadcast until the user rejoins it", () => {
  const broadcast = createBroadcast();
  broadcast.updateWorkspace("source", ["tab"], ["source", "peer"]);
  broadcast.register("tab", "source", vi.fn());
  const remove = broadcast.register("tab", "peer", vi.fn());
  broadcast.toggle("tab", "tab");
  expect(isBroadcastRecipient(broadcast.store.getState(), "peer")).toBe(true);

  // Its Connection drops and comes back with a new shell.
  remove();
  const reconnected = vi.fn();
  broadcast.register("tab", "peer", reconnected, undefined, undefined, undefined, { newShell: true });
  expect(isBroadcastRecipient(broadcast.store.getState(), "peer")).toBe(false);
  expect(leftBroadcast(broadcast.store.getState(), "peer")).toBe(true);
  expect(broadcast.capture("source")!.peerIds()).toEqual([]);
  broadcast.capture("source")!.send("ls");
  expect(reconnected).not.toHaveBeenCalled();

  broadcast.rejoin("peer");
  expect(leftBroadcast(broadcast.store.getState(), "peer")).toBe(false);
  broadcast.capture("source")!.send("ls");
  expect(reconnected).toHaveBeenCalledExactlyOnceWith("ls");
});

it("lets a new shell join when Broadcast was off, and every Terminal join a new Broadcast", () => {
  const broadcast = createBroadcast();
  broadcast.updateWorkspace("source", ["tab"], ["source", "peer"]);
  broadcast.register("tab", "source", vi.fn());
  broadcast.register("tab", "peer", vi.fn(), undefined, undefined, undefined, { newShell: true });
  broadcast.toggle("tab", "tab");
  expect(isBroadcastRecipient(broadcast.store.getState(), "peer")).toBe(true);

  broadcast.register("tab", "peer", vi.fn(), undefined, undefined, undefined, { newShell: true });
  expect(isBroadcastRecipient(broadcast.store.getState(), "peer")).toBe(false);
  broadcast.stop();
  broadcast.toggle("window", "tab");
  expect(isBroadcastRecipient(broadcast.store.getState(), "peer")).toBe(true);
});

it("wraps a Broadcast paste in each recipient's own bracketed-paste mode", () => {
  const broadcast = createBroadcast();
  const plain = vi.fn();
  const bracketed = vi.fn();
  broadcast.updateWorkspace("source", ["tab"], ["source", "plain", "bracketed"]);
  broadcast.register("tab", "source", vi.fn(), () => true);
  broadcast.register("tab", "plain", plain, () => false);
  broadcast.register("tab", "bracketed", bracketed, () => true);
  broadcast.toggle("tab", "tab");

  broadcast.capture("source")!.paste("cd /tmp\nls");
  expect(plain).toHaveBeenCalledExactlyOnceWith("cd /tmp\rls");
  expect(bracketed).toHaveBeenCalledExactlyOnceWith("\x1b[200~cd /tmp\rls\x1b[201~");
});
