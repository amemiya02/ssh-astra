import { expect, it, vi } from "vitest";
import { broadcastGroupOf, createBroadcast, isBroadcastRecipient } from "./broadcast";

/** Three Terminals in one tab and one in another, all open. */
function workspace() {
  const broadcast = createBroadcast();
  const writes = { a: vi.fn(), b: vi.fn(), c: vi.fn(), d: vi.fn() };
  broadcast.updateWorkspace("a", ["tab", "other"], ["a", "b", "c", "d"]);
  broadcast.register("tab", "a", writes.a);
  broadcast.register("tab", "b", writes.b);
  broadcast.register("tab", "c", writes.c);
  broadcast.register("other", "d", writes.d);
  return { broadcast, writes };
}

it("broadcasts only to the members of the focused Terminal's named group, across tabs", () => {
  const { broadcast, writes } = workspace();
  const web = broadcast.createGroup("web", "a");
  broadcast.joinGroup("d", web);
  broadcast.createGroup("db", "b");

  broadcast.toggleGroup(web);
  const state = broadcast.store.getState();
  expect(["a", "b", "c", "d"].filter((id) => isBroadcastRecipient(state, id))).toEqual(["a", "d"]);
  broadcast.capture("a")!.send("ls");
  expect(writes.d).toHaveBeenCalledExactlyOnceWith("ls");
  expect(writes.b).not.toHaveBeenCalled();
  expect(writes.c).not.toHaveBeenCalled();
  // Pastes, Snippets and timed sends count and capture the same audience.
  expect(broadcast.captureInput("a")!.recipients()).toBe(2);
  expect(broadcast.capture("a")!.peerIds()).toEqual(["d"]);

  // A Terminal outside the group types only into itself.
  broadcast.updateWorkspace("c", ["tab", "other"], ["a", "b", "c", "d"]);
  expect(broadcast.capture("c")).toBeUndefined();
  expect(broadcast.captureInput("c")!.recipients()).toBe(1);

  broadcast.toggleGroup(web);
  expect(broadcast.store.getState().mode).toBeNull();
});

it("keeps each Terminal in at most one named group and drops a group once it has no members", () => {
  const { broadcast } = workspace();
  const web = broadcast.createGroup("web", "a");
  broadcast.joinGroup("b", web);
  const db = broadcast.createGroup("db", "b");
  const state = () => broadcast.store.getState();
  expect(broadcastGroupOf(state(), "a")?.name).toBe("web");
  expect(broadcastGroupOf(state(), "b")?.id).toBe(db);
  expect(state().groups.map((group) => [group.name, group.paneIds])).toEqual([["web", ["a"]], ["db", ["b"]]]);

  broadcast.toggleGroup(db);
  broadcast.joinGroup("b", null);
  expect(state().groups.map((group) => group.name)).toEqual(["web"]);
  // The group being broadcast to is gone, and so is its Broadcast.
  expect(state().mode).toBeNull();
});

it("takes closed Terminals out of their groups but keeps Broadcast on the rest", () => {
  const { broadcast } = workspace();
  const web = broadcast.createGroup("web", "a");
  broadcast.joinGroup("b", web);
  broadcast.joinGroup("c", web);
  broadcast.toggleGroup(web);

  broadcast.keepGroupMembers(["a", "b", "d"]);
  expect(broadcastGroupOf(broadcast.store.getState(), "c")).toBeUndefined();
  expect(broadcast.store.getState().groups[0]!.paneIds).toEqual(["a", "b"]);
  expect(broadcast.store.getState().mode).toEqual({ scope: "group", groupId: web });

  broadcast.keepGroupMembers(["d"]);
  expect(broadcast.store.getState().groups).toEqual([]);
  expect(broadcast.store.getState().mode).toBeNull();
});

it("starts with the groups saved for the Window, keeping only open Terminals", () => {
  const broadcast = createBroadcast([{ id: "g", name: "web", paneIds: ["a", "b"] }]);
  broadcast.updateWorkspace("a", ["tab"], ["a", "b"]);
  const b = vi.fn();
  broadcast.register("tab", "a", vi.fn());
  broadcast.register("tab", "b", b);
  broadcast.toggleGroup("g");
  broadcast.capture("a")!.send("x");
  expect(b).toHaveBeenCalledExactlyOnceWith("x");
});

it("lets the user pause and resume any Broadcast", () => {
  const { broadcast, writes } = workspace();
  broadcast.toggle("tab", "tab");
  broadcast.pause();
  expect(broadcast.store.getState().paused).toEqual({ byUser: true });
  broadcast.capture("a")?.send("ls");
  expect(broadcast.captureInput("a")!.recipients()).toBe(1);
  expect(writes.b).not.toHaveBeenCalled();

  broadcast.resume();
  expect(broadcast.store.getState().paused).toBeNull();
  broadcast.capture("a")!.send("ls");
  expect(writes.b).toHaveBeenCalledExactlyOnceWith("ls");

  // Starting another Broadcast clears the pause.
  broadcast.pause();
  const web = broadcast.createGroup("web", "a");
  broadcast.toggleGroup(web);
  expect(broadcast.store.getState().paused).toBeNull();
});

it("pauses a group Broadcast when a Terminal joining it asks for a password", () => {
  const { broadcast } = workspace();
  const prompt = { row: 0, text: "Password: " };
  broadcast.register("tab", "c", vi.fn(), undefined, undefined, undefined, { cursorLine: () => prompt });
  const web = broadcast.createGroup("web", "a");
  broadcast.toggleGroup(web);
  expect(broadcast.store.getState().paused).toBeNull();
  broadcast.joinGroup("c", web);
  expect(broadcast.store.getState().paused).toEqual({ paneId: "c" });
});

it("stops relaying keys to a Terminal taken out of the group while a key capture is held", () => {
  const { broadcast, writes } = workspace();
  const web = broadcast.createGroup("web", "a");
  broadcast.joinGroup("b", web);
  broadcast.joinGroup("c", web);
  broadcast.toggleGroup(web);
  const held = broadcast.capture("a")!;
  broadcast.joinGroup("c", null);
  held.send("ls");
  expect(writes.b).toHaveBeenCalledExactlyOnceWith("ls");
  expect(writes.c).not.toHaveBeenCalled();
});

it("follows a Terminal into the tab it was dragged to", () => {
  const broadcast = createBroadcast();
  broadcast.updateWorkspace("a", ["tab", "other"], ["a", "b", "c"]);
  broadcast.register("tab", "a", vi.fn());
  broadcast.register("tab", "b", vi.fn());
  const moved = vi.fn();
  const unregister = broadcast.register("other", "c", moved);
  broadcast.toggle("tab", "tab");
  expect(isBroadcastRecipient(broadcast.store.getState(), "c")).toBe(false);

  broadcast.updateWorkspace("a", ["tab"], ["a", "b", "c"]);
  broadcast.followTabs(new Map([["a", "tab"], ["b", "tab"], ["c", "tab"]]));
  expect(isBroadcastRecipient(broadcast.store.getState(), "c")).toBe(true);
  broadcast.capture("a")!.send("ls");
  expect(moved).toHaveBeenCalledExactlyOnceWith("ls");

  // Unregistering the shell still removes it.
  unregister();
  expect(isBroadcastRecipient(broadcast.store.getState(), "c")).toBe(false);
});
