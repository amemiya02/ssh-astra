import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { startI18n } from "@/i18n";
import {
  signalProcess, watchResources, type ProcessUsage, type ResourceEvent, type ResourceSection, type ResourceSnapshot,
} from "@/lib/ipc/resources";
import { getSetting, setSetting } from "@/lib/storage";
import { resourceSetting } from "./resource-settings";
import { ResourcePanel } from "./ResourcePanel";

vi.mock("@/lib/ipc/resources", () => ({ watchResources: vi.fn(), signalProcess: vi.fn() }));

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
});

afterEach(() => {
  setSetting(resourceSetting, { intervalSeconds: 2, expanded: [] });
});

const base: ResourceSnapshot = {
  cpuPercent: 10, cores: 2, load: [0, 0, 0], memory: { used: 1, total: 2 }, swap: { used: 0, total: 0 },
  disks: [], network: [], uptimeSeconds: 60, processes: null, containers: null, gpus: null,
};
const processes: ProcessUsage[] = [
  { pid: 1, user: "root", cpuPercent: 0, memory: 9 * 1024, command: "/sbin/init" },
  { pid: 4410, user: "deploy", cpuPercent: 150, memory: 4 * 1024 * 1024, command: "node server.js" },
  { pid: 812, user: "postgres", cpuPercent: 12.5, memory: 2048, command: "postgres: checkpointer" },
];

function mount() {
  const subscriptions: {
    sections: readonly ResourceSection[]; emit(event: ResourceEvent): void; setSections: ReturnType<typeof vi.fn>;
  }[] = [];
  vi.mocked(watchResources).mockImplementation((_id, _interval, emit, sections = []) => {
    const subscription = { sections, emit, stop: vi.fn(), setInterval: vi.fn(), setSections: vi.fn() };
    subscriptions.push(subscription);
    return subscription;
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() => root.render(
    <TooltipProvider><ResourcePanel terminalId={3} generation={0} histories={new Map()} /></TooltipProvider>,
  ));
  const button = (name: string) => Array.from(document.querySelectorAll("button"))
    .find((node) => node.textContent === name || node.getAttribute("aria-label") === name);
  const rows = () => Array.from(container.querySelectorAll("tbody tr"), (row) => row.querySelector("td")!.textContent);
  return {
    subscriptions, container, button, rows,
    snapshot: (list: ProcessUsage[] | null) =>
      act(() => subscriptions.at(-1)!.emit({ type: "snapshot", snapshot: { ...base, processes: list } })),
    unmount: () => { act(() => root.unmount()); container.remove(); },
  };
}

it("asks for processes only while the section is expanded, and finds and sorts them", () => {
  const panel = mount();
  try {
    expect(panel.subscriptions[0]!.sections).toEqual([]);
    panel.snapshot(null);
    const header = panel.button("Processes")!;
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(panel.container.querySelector("table")).toBeNull();

    act(() => header.click());
    expect(getSetting(resourceSetting).expanded).toEqual(["processes"]);
    expect(panel.subscriptions[0]!.setSections).toHaveBeenLastCalledWith(["processes"]);
    expect(panel.container.textContent).toContain("Listing processes…");
    panel.snapshot(processes);
    expect(panel.rows()).toEqual(["4410", "812", "1"]);
    expect(panel.container.textContent).toContain("3 processes");

    act(() => panel.button("Memory")!.click());
    expect(panel.rows()).toEqual(["4410", "1", "812"]);
    act(() => panel.button("PID")!.click());
    expect(panel.rows()).toEqual(["1", "812", "4410"]);

    const search = panel.container.querySelector<HTMLInputElement>('input[aria-label="Search processes"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "POSTGRES");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(panel.rows()).toEqual(["812"]);

    act(() => panel.button("Processes")!.click());
    expect(panel.subscriptions[0]!.setSections).toHaveBeenLastCalledWith([]);
    expect(panel.container.querySelector("table")).toBeNull();
  } finally {
    panel.unmount();
  }

  // Reopened with the section expanded: the first request already asks for it.
  setSetting(resourceSetting, { intervalSeconds: 2, expanded: ["processes"] });
  const again = mount();
  try {
    expect(again.subscriptions[0]!.sections).toEqual(["processes"]);
    again.snapshot(null);
    again.snapshot(null);
    expect(again.container.textContent).toContain("Could not list processes");
  } finally {
    again.unmount();
  }
});

it("asks before sending a signal and says plainly when it is not permitted", async () => {
  setSetting(resourceSetting, { intervalSeconds: 2, expanded: ["processes"] });
  const panel = mount();
  try {
    panel.snapshot(processes);
    act(() => panel.button("Send a signal to process 1")!.click());
    expect(signalProcess).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Send a signal to process 1?");
    const signal = document.querySelector<HTMLSelectElement>('select[aria-label="Signal"]')!;
    expect(signal.value).toBe("term");
    act(() => {
      signal.value = "kill";
      signal.dispatchEvent(new Event("change", { bubbles: true }));
    });

    vi.mocked(signalProcess).mockRejectedValueOnce({ kind: "permissionDenied", message: "not permitted" });
    await act(async () => panel.button("Send KILL")!.click());
    expect(signalProcess).toHaveBeenCalledExactlyOnceWith(3, 1, "kill");
    expect(document.querySelector('[role="alert"]')!.textContent)
      .toBe("Not permitted: process 1 belongs to another user. Only its owner or root can signal it.");

    vi.mocked(signalProcess).mockResolvedValueOnce(undefined);
    await act(async () => panel.button("Send KILL")!.click());
    expect(document.body.textContent).not.toContain("Send a signal to process 1?");
  } finally {
    panel.unmount();
  }
});
