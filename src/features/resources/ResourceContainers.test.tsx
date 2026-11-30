import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { startI18n } from "@/i18n";
import {
  watchResources, type ContainerReport, type GpuReport, type ResourceEvent, type ResourceSection, type ResourceSnapshot,
} from "@/lib/ipc/resources";
import { getSetting, setSetting } from "@/lib/storage";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import { resourceSetting } from "./resource-settings";
import { ResourcePanel } from "./ResourcePanel";

vi.mock("@/lib/ipc/resources", () => ({ watchResources: vi.fn(), signalProcess: vi.fn() }));

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  startI18n();
});

afterEach(() => {
  setSetting(resourceSetting, { intervalSeconds: 2, expanded: [] });
  setSetting(privacyModeSetting, false);
});

const base: ResourceSnapshot = {
  cpuPercent: 10, cores: 2, load: [0, 0, 0], memory: { used: 1, total: 2 }, swap: { used: 0, total: 0 },
  disks: [], network: [], uptimeSeconds: 60, processes: null, containers: null, gpus: null,
};

const listed: ContainerReport = {
  state: "listed",
  containers: [
    { id: "9f3c2a1b7d4e", name: "web", image: "nginx:1.27", state: "running", status: "Up 3 hours", ports: "0.0.0.0:8080->80/tcp" },
    { id: "0a8d6f2c3e1b", name: "migrate", image: "10.0.4.12:5000/migrate:1.0", state: "exited", status: "Exited (0) 5 minutes ago", ports: "" },
  ],
};

const gpus: GpuReport = {
  state: "listed",
  gpus: [
    { index: 0, name: "NVIDIA A100", utilizationPercent: 87, memory: { used: 60 * 1024 ** 3, total: 80 * 1024 ** 3 }, temperatureCelsius: 64 },
    { index: 1, name: "GeForce GTX 1080", utilizationPercent: null, memory: null, temperatureCelsius: null },
  ],
};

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
  const button = (name: string) => Array.from(container.querySelectorAll("button"))
    .find((node) => node.textContent === name);
  return {
    subscriptions, container, button,
    snapshot: (snapshot: Partial<ResourceSnapshot>) =>
      act(() => subscriptions.at(-1)!.emit({ type: "snapshot", snapshot: { ...base, ...snapshot } })),
    unmount: () => { act(() => root.unmount()); container.remove(); },
  };
}

it("shows no Containers or GPUs section on a Host without Docker or nvidia-smi", () => {
  const panel = mount();
  try {
    panel.snapshot({});
    expect(panel.button("Containers")).toBeUndefined();
    expect(panel.button("GPUs")).toBeUndefined();
    expect(panel.container.querySelector('[role="alert"]')).toBeNull();
  } finally {
    panel.unmount();
  }
});

it("lists containers only while expanded, with addresses through privacy mode", () => {
  const panel = mount();
  try {
    panel.snapshot({ containers: { state: "notSampled" } });
    const header = panel.button("Containers")!;
    expect(header.getAttribute("aria-expanded")).toBe("false");

    act(() => header.click());
    expect(getSetting(resourceSetting).expanded).toEqual(["containers"]);
    expect(panel.subscriptions[0]!.setSections).toHaveBeenLastCalledWith(["containers"]);
    expect(panel.container.textContent).toContain("Listing containers…");

    panel.snapshot({ containers: listed });
    const rows = Array.from(panel.container.querySelectorAll("tbody tr"), (row) => row.textContent);
    expect(rows[0]).toContain("web");
    expect(rows[0]).toContain("Up 3 hours");
    expect(rows[1]).toContain("10.0.4.12:5000/migrate:1.0");
    expect(panel.container.textContent).toContain("2 containers");

    act(() => setSetting(privacyModeSetting, true));
    expect(panel.container.textContent).not.toContain("10.0.4.12");

    act(() => panel.button("Containers")!.click());
    expect(panel.subscriptions[0]!.setSections).toHaveBeenLastCalledWith([]);
    expect(panel.container.querySelector("table")).toBeNull();
  } finally {
    panel.unmount();
  }
});

it("says plainly when Docker refuses the user or is not running", () => {
  setSetting(resourceSetting, { intervalSeconds: 2, expanded: ["containers"] });
  const panel = mount();
  try {
    expect(panel.subscriptions[0]!.sections).toEqual(["containers"]);
    panel.snapshot({ containers: { state: "denied" } });
    expect(panel.container.textContent).toContain("docker group");
    panel.snapshot({ containers: { state: "unavailable" } });
    expect(panel.container.textContent).toContain("Docker is not running");
    panel.snapshot({ containers: { state: "listed", containers: [] } });
    expect(panel.container.textContent).toContain("No containers.");
  } finally {
    panel.unmount();
  }
});

it("shows each GPU's use, memory and temperature while expanded", () => {
  setSetting(resourceSetting, { intervalSeconds: 2, expanded: ["gpus"] });
  const panel = mount();
  try {
    expect(panel.subscriptions[0]!.sections).toEqual(["gpus"]);
    panel.snapshot({ gpus: { state: "notSampled" } });
    expect(panel.container.textContent).toContain("Reading GPUs…");
    panel.snapshot({ gpus });
    const text = panel.container.textContent;
    expect(text).toContain("NVIDIA A100");
    expect(text).toContain("87%");
    expect(text).toContain("60 GiB / 80 GiB");
    expect(text).toContain("64 °C");
    // What the card does not report is a dash.
    expect(text).toContain("GeForce GTX 1080");
    // No driver or no GPU: the section goes, as on a Host without nvidia-smi.
    panel.snapshot({ gpus: { state: "unavailable" } });
    expect(panel.container.textContent).not.toContain("GPUs");
    panel.snapshot({ gpus: { state: "listed", gpus: [] } });
    expect(panel.container.textContent).not.toContain("GPUs");
  } finally {
    panel.unmount();
  }
});
