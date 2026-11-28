import { expect, it, vi } from "vitest";
import { broadcastTypesInto, createBroadcast, isBroadcastRecipient } from "./broadcast";

it("keeps a Terminal running an In-terminal transfer out of Broadcast, as source and as recipient", () => {
  const broadcast = createBroadcast();
  broadcast.updateWorkspace("source", ["tab"], ["source", "peer", "other"]);
  const source = vi.fn();
  const peer = vi.fn();
  const other = vi.fn();
  broadcast.register("tab", "source", source);
  broadcast.register("tab", "peer", peer);
  broadcast.register("tab", "other", other);
  broadcast.toggle("tab", "tab");

  broadcast.setTransferring("peer", true);
  expect(isBroadcastRecipient(broadcast.store.getState(), "peer")).toBe(false);
  // Still a Terminal Broadcast types into: its transfer program would have been turned down.
  expect(broadcastTypesInto(broadcast.store.getState(), "peer")).toBe(true);
  broadcast.capture("source")!.send("\x03");
  expect(peer).not.toHaveBeenCalled();
  expect(other).toHaveBeenCalledExactlyOnceWith("\x03");

  // Keys pressed in a transferring source (Ctrl-C stops its transfer) reach no peer.
  broadcast.setTransferring("source", true);
  expect(broadcast.capture("source")).toBeUndefined();

  broadcast.setTransferring("source", false);
  broadcast.setTransferring("peer", false);
  broadcast.capture("source")!.send("ls");
  expect(peer).toHaveBeenCalledExactlyOnceWith("ls");
});

it("says which Terminals Broadcast types into: in the running group, not left", () => {
  const broadcast = createBroadcast();
  broadcast.updateWorkspace("source", ["tab", "second"], ["source", "peer", "elsewhere"]);
  broadcast.register("tab", "source", vi.fn());
  broadcast.register("tab", "peer", vi.fn());
  broadcast.register("second", "elsewhere", vi.fn());
  expect(broadcastTypesInto(broadcast.store.getState(), "peer")).toBe(false);

  broadcast.toggle("tab", "tab");
  expect(broadcastTypesInto(broadcast.store.getState(), "source")).toBe(true);
  expect(broadcastTypesInto(broadcast.store.getState(), "peer")).toBe(true);
  expect(broadcastTypesInto(broadcast.store.getState(), "elsewhere")).toBe(false);

  broadcast.register("tab", "peer", vi.fn(), undefined, undefined, undefined, { newShell: true });
  expect(broadcastTypesInto(broadcast.store.getState(), "peer")).toBe(false);
  broadcast.stop();
  expect(broadcastTypesInto(broadcast.store.getState(), "source")).toBe(false);
});
