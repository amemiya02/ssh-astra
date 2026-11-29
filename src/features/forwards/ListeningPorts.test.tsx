import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { hostsStore } from "@/features/hosts/hostsStore";
import { startI18n } from "@/i18n";
import type { ForwardDraft, PortDiscovery } from "@/lib/ipc/forwards";
import type { Host } from "@/lib/ipc/hosts";
import { getSetting, setSetting } from "@/lib/storage";
import { forwardsStore } from "./forwardsStore";
import { ignoredListeningPortsSetting, listeningPortMarks } from "./listeningPortMarks";
import { PortForwardsPanel } from "./PortForwardsPanel";

const ipc = vi.hoisted(() => ({
  listeningPorts: vi.fn<(hostId: string) => Promise<PortDiscovery>>(),
  saveForward: vi.fn<(hostId: string, draft: ForwardDraft, id?: string) => Promise<unknown>>(),
  startForward: vi.fn<(hostId: string, id: string, ask: unknown) => Promise<void>>(),
}));
vi.mock("@/lib/ipc/forwards", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ipc/forwards")>()),
  ...ipc,
}));

const host: Host = {
  id: "db",
  name: "Database",
  address: "db.example.test",
  port: 22,
  user: "dev",
  auth: { type: "password" },
  jumpHost: null,
  groupId: null,
  forwards: [],
};

let container: HTMLDivElement;
let root: Root;
let visibility: DocumentVisibilityState;

beforeEach(() => {
  startI18n();
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  hostsStore.setState({ tree: { hosts: [host], groups: [] }, status: "ready" });
  forwardsStore.setState({ states: {} });
  listeningPortMarks.clear();
  setSetting(ignoredListeningPortsSetting, {});
  ipc.listeningPorts.mockReset().mockResolvedValue({
    state: "ports",
    ports: [{ port: 5432, addresses: ["127.0.0.1", "::1"], processes: ["postgres"], target: "127.0.0.1" }],
  });
  ipc.saveForward.mockReset().mockImplementation((_, draft) => Promise.resolve({ id: "saved", ...draft }));
  ipc.startForward.mockReset().mockResolvedValue();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const render = async (visible = true) => {
  act(() => root.render(<TooltipProvider><PortForwardsPanel host={host} visible={visible} /></TooltipProvider>));
  await act(() => vi.advanceTimersByTimeAsync(0));
};

it("lists the Host's listening ports and forwards one to the same port here with a click", async () => {
  await render();
  const row = container.querySelector("[data-listening-port='5432']");
  expect(row?.textContent).toContain("postgres");
  expect(row?.textContent).toContain("127.0.0.1, ::1");

  const forward = row!.querySelector<HTMLButtonElement>("button[aria-label='Forward port 5432 to the same port on this computer']");
  await act(async () => forward!.click());

  expect(ipc.saveForward).toHaveBeenCalledWith("db", {
    type: "local", label: "postgres", autoStart: false,
    bindAddress: "", bindPort: 5432, remoteHost: "127.0.0.1", remotePort: 5432,
  }, undefined);
  expect(ipc.startForward).toHaveBeenCalledWith("db", "saved", expect.any(Function));
  // The new rule is listed with the others; the port now offers Start instead of another rule.
  expect(container.querySelector("ul[aria-label='Port forwards on Database']")?.textContent).toContain("postgres");
  expect(container.querySelector("[data-listening-port='5432'] button")?.textContent).toBe("Start");
});

it("probes only while the tab and its Window are shown", async () => {
  await render(false);
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(ipc.listeningPorts).not.toHaveBeenCalled();

  await render(true);
  expect(ipc.listeningPorts).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(ipc.listeningPorts).toHaveBeenCalledTimes(2);

  visibility = "hidden";
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(ipc.listeningPorts).toHaveBeenCalledTimes(2);
});

it("says when the Host cannot list its ports or is not connected", async () => {
  ipc.listeningPorts.mockResolvedValue({ state: "unavailable" });
  await render();
  expect(container.textContent).toContain("Not available: Database has none of the tools that list listening ports");

  act(() => root.unmount());
  root = createRoot(container);
  ipc.listeningPorts.mockRejectedValue({ kind: "notConnected", message: "not connected" });
  await render();
  expect(container.textContent).toContain("Connect to Database to see the ports it listens on.");
});

const postgres = { port: 5432, addresses: ["127.0.0.1"], processes: ["postgres"], target: "127.0.0.1" };
const web = { port: 8080, addresses: ["127.0.0.1"], processes: ["node"], target: "127.0.0.1" };
const row = (port: number) => container.querySelector(`[data-listening-port='${port}']`);
const probeAgain = () => act(() => vi.advanceTimersByTimeAsync(5000));

it("marks a port that starts listening while the tab is open, until the user comes back", async () => {
  ipc.listeningPorts.mockResolvedValue({ state: "ports", ports: [postgres] });
  await render();
  expect(row(5432)?.textContent).not.toContain("New");

  ipc.listeningPorts.mockResolvedValue({ state: "ports", ports: [postgres, web] });
  await probeAgain();
  expect(row(8080)?.textContent).toContain("New");
  expect(row(5432)?.textContent).not.toContain("New");

  // Seen once the tab was shown: back on it, only ports that appeared meanwhile are new.
  await render(false);
  ipc.listeningPorts.mockResolvedValue({ state: "ports", ports: [postgres, web, { ...web, port: 9090 }] });
  await render(true);
  expect(row(8080)?.textContent).not.toContain("New");
  expect(row(9090)?.textContent).toContain("New");
});

it("ignores a port on this Host until the user stops ignoring it", async () => {
  ipc.listeningPorts.mockResolvedValue({ state: "ports", ports: [postgres, web] });
  await render();
  const ignore = row(8080)!.querySelector<HTMLButtonElement>("button[aria-label='Ignore port 8080']");
  act(() => ignore!.click());

  expect(row(8080)).toBeNull();
  expect(row(5432)).not.toBeNull();
  expect(getSetting(ignoredListeningPortsSetting)).toEqual({ db: [8080] });
  expect(container.textContent).toContain("1 ignored port");

  const show = [...container.querySelectorAll("button")].find((button) => button.textContent === "Show");
  act(() => show!.click());
  const unignore = row(8080)!.querySelector<HTMLButtonElement>("button[aria-label='Stop ignoring port 8080']");
  act(() => unignore!.click());
  expect(getSetting(ignoredListeningPortsSetting)).toEqual({});
  expect(row(8080)?.querySelector("button[aria-label='Ignore port 8080']")).not.toBeNull();
});

it("warns when a database listens on every address of the server", async () => {
  ipc.listeningPorts.mockResolvedValue({
    state: "ports",
    ports: [{ ...postgres, addresses: ["0.0.0.0", "::"] }, { port: 22, addresses: ["0.0.0.0"], processes: ["sshd"], target: "127.0.0.1" }],
  });
  await render();
  expect(row(5432)?.textContent).toContain("PostgreSQL listens on every address of Database");
  expect(row(22)?.textContent).not.toContain("every address");
});
