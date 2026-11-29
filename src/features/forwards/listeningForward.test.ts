import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ListeningPort, PortDiscovery, PortForward } from "@/lib/ipc/forwards";
import { createListeningPortsPoller, listeningForwardDraft, listeningPortRule } from "./listeningForward";

const postgres: ListeningPort = { port: 5432, addresses: ["::1", "127.0.0.1"], processes: ["postgres"], target: "127.0.0.1" };

it("forwards a listening port to the same port here, without starting it on connect", () => {
  expect(listeningForwardDraft(postgres)).toEqual({
    type: "local",
    label: "postgres",
    autoStart: false,
    bindAddress: "",
    bindPort: 5432,
    remoteHost: "127.0.0.1",
    remotePort: 5432,
  });
  expect(listeningForwardDraft({ port: 8080, addresses: ["10.0.0.5"], processes: [], target: "10.0.0.5" }))
    .toMatchObject({ label: "", bindPort: 8080, remoteHost: "10.0.0.5", remotePort: 8080, autoStart: false });
});

it("finds the rule that already forwards a listening port", () => {
  const rule = (id: string, fields: Partial<PortForward>): PortForward => ({
    id, type: "local", label: "", autoStart: false, bindAddress: "127.0.0.1",
    bindPort: 5432, remoteHost: "127.0.0.1", remotePort: 5432, ...fields,
  } as PortForward);
  const elsewhere = rule("elsewhere", { remoteHost: "db.internal" });
  const other = rule("other", { bindPort: 15432 });
  const same = rule("same", {});
  expect(listeningPortRule([elsewhere, other, same], postgres)?.id).toBe("same");
  expect(listeningPortRule([elsewhere, other], postgres)).toBeUndefined();
  expect(listeningPortRule([rule("localhost", { remoteHost: "localhost" })], postgres)?.id).toBe("localhost");
});

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("probes while shown, on a fixed interval, and stops once hidden", async () => {
  const found: PortDiscovery = { state: "ports", ports: [postgres] };
  const probe = vi.fn(() => Promise.resolve(found));
  const results: unknown[] = [];
  const poller = createListeningPortsPoller({ probe, intervalMs: 5000, onResult: (result) => results.push(result) });

  expect(probe).not.toHaveBeenCalled();
  poller.setShown(true);
  expect(probe).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(0);
  expect(results).toEqual([{ state: "done", discovery: found }]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(probe).toHaveBeenCalledTimes(2);

  poller.setShown(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(probe).toHaveBeenCalledTimes(2);

  poller.setShown(true);
  expect(probe).toHaveBeenCalledTimes(3);
  poller.dispose();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(probe).toHaveBeenCalledTimes(3);
});

it("waits for a slow probe instead of starting another, and drops its answer once hidden", async () => {
  let answer: (discovery: PortDiscovery) => void = () => {};
  const probe = vi.fn(() => new Promise<PortDiscovery>((resolve) => { answer = resolve; }));
  const results: unknown[] = [];
  const poller = createListeningPortsPoller({ probe, intervalMs: 5000, onResult: (result) => results.push(result) });

  poller.setShown(true);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(probe).toHaveBeenCalledTimes(1);
  poller.setShown(false);
  answer({ state: "unavailable" });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(results).toEqual([]);
  expect(probe).toHaveBeenCalledTimes(1);
});

it("reports a failed probe and tries again on the next interval", async () => {
  const probe = vi.fn()
    .mockRejectedValueOnce({ kind: "notConnected", message: "not connected" })
    .mockResolvedValue({ state: "unavailable" });
  const results: unknown[] = [];
  const poller = createListeningPortsPoller({ probe, intervalMs: 5000, onResult: (result) => results.push(result) });

  poller.setShown(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(results).toEqual([{ state: "failed", error: { kind: "notConnected", message: "not connected" } }]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(results.at(-1)).toEqual({ state: "done", discovery: { state: "unavailable" } });
  poller.dispose();
});
