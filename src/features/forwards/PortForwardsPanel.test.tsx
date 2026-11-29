import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { startI18n } from "@/i18n";
import type { Host } from "@/lib/ipc/hosts";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import { setSetting } from "@/lib/storage";
import { hostsStore } from "@/features/hosts/hostsStore";
import { forwardsStore } from "./forwardsStore";
import { PortForwardsPanel } from "./PortForwardsPanel";

it("lists an HTTP CONNECT rule and offers only its listening end in the editor", () => {
  startI18n();
  const host: Host = {
    id: "web",
    name: "Web",
    address: "web.example.test",
    port: 22,
    user: "dev",
    auth: { type: "password" },
    jumpHost: null,
    groupId: null,
    forwards: [
      { id: "http", type: "http", label: "", autoStart: false, bindAddress: "127.0.0.1", bindPort: 8080 },
    ],
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);

  try {
    act(() => root.render(<TooltipProvider><PortForwardsPanel host={host} /></TooltipProvider>));
    const row = container.querySelector("li");
    expect(row?.textContent).toContain("HTTP CONNECT");
    expect(row?.textContent).toContain("localhost:8080");

    const add = [...container.querySelectorAll("button")].find((button) => button.textContent === "Add Port forward");
    expect(add).toBeDefined();
    act(() => add!.click());
    const option = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
      .find((button) => button.textContent === "HTTP");
    expect(option).toBeDefined();
    act(() => option!.click());

    const form = container.querySelector("form");
    const labels = [...form!.querySelectorAll("label")].map((label) => label.textContent);
    expect(labels).toEqual(["Name", "Local port", "Automatic", "Listen address", "Connect on demand", "Start when connected"]);
    expect(form?.textContent).toContain("HTTP CONNECT");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("shows a rule's ends, its label and a failure with stand-in addresses in privacy mode", () => {
  startI18n();
  const host: Host = {
    id: "db",
    name: "db.corp.lan",
    address: "db.corp.lan",
    port: 22,
    user: "dev",
    auth: { type: "password" },
    jumpHost: null,
    groupId: null,
    forwards: [{
      id: "pg", type: "local", label: "pg on 10.4.0.2", autoStart: false,
      bindAddress: "127.0.0.1", bindPort: 15432, remoteHost: "10.4.0.2", remotePort: 5432,
    }],
  };
  forwardsStore.setState({ states: { pg: { hostId: "db", forwardId: "pg", status: { state: "failed", reason: "connect to 10.4.0.2:5432 via db.corp.lan refused" } } } });
  hostsStore.setState({ tree: { hosts: [host], groups: [] }, status: "ready" });
  setSetting(privacyModeSetting, true);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);

  try {
    act(() => root.render(<TooltipProvider><PortForwardsPanel host={host} /></TooltipProvider>));
    const text = container.textContent!;
    expect(container.innerHTML).not.toContain("10.4.0.2");
    expect(container.innerHTML).not.toContain("db.corp.lan");
    const ip = /(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+/.exec(text)?.[0] ?? "missing";
    expect(text).toContain(`pg on ${ip}`);
    expect(text).toContain(`localhost:15432${ip}:5432`);
    expect(text).toMatch(new RegExp(`connect to ${ip.replaceAll(".", "\\.")}:5432 via host-[0-9a-f]{6}\\.example\\.com refused`));
  } finally {
    act(() => root.unmount());
    container.remove();
    setSetting(privacyModeSetting, false);
    vi.unstubAllGlobals();
  }
});

it("describes the rule in the editor as the user types", () => {
  startI18n();
  const host: Host = {
    id: "app",
    name: "App",
    address: "app.example.test",
    port: 22,
    user: "dev",
    auth: { type: "password" },
    jumpHost: null,
    groupId: null,
    forwards: [],
  };
  hostsStore.setState({ tree: { hosts: [host], groups: [] }, status: "ready" });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const type = (id: string, value: string) => {
    const input = container.querySelector<HTMLInputElement>(`#${id}`)!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setValue.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  try {
    act(() => root.render(<TooltipProvider><PortForwardsPanel host={host} /></TooltipProvider>));
    const add = [...container.querySelectorAll("button")].find((button) => button.textContent === "Add Port forward");
    act(() => add!.click());
    const description = () => container.querySelector("[data-forward-description]")?.textContent;
    expect(description()).toBe(
      "Connections to localhost:… on this computer go through the Host to …. Only programs on this computer can connect.",
    );

    type("forward-form-bindPort", "15432");
    type("forward-form-targetHost", "db");
    type("forward-form-targetPort", "5432");
    type("forward-form-bindAddress", "0.0.0.0");

    expect(description()).toBe(
      "Connections to 0.0.0.0:15432 on this computer go through the Host to db:5432. Any device that can reach this computer can connect.",
    );
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("shows an automatic port as auto until it runs, then the port it got, ready to copy", () => {
  startI18n();
  const host: Host = {
    id: "auto",
    name: "Auto",
    address: "auto.example.test",
    port: 22,
    user: "dev",
    auth: { type: "password" },
    jumpHost: null,
    groupId: null,
    forwards: [{
      id: "socks", type: "dynamic", label: "", autoStart: false, bindAddress: "127.0.0.1", bindPort: 0,
    }],
  };
  hostsStore.setState({ tree: { hosts: [host], groups: [] }, status: "ready" });
  forwardsStore.setState({ states: {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);

  try {
    act(() => root.render(<TooltipProvider><PortForwardsPanel host={host} /></TooltipProvider>));
    const row = () => container.querySelector("li")!;
    expect(row().textContent).toContain("localhost:auto");
    expect(row().querySelector('button[aria-label^="Copy"]')).toBeNull();

    act(() => forwardsStore.setState({
      states: { socks: { hostId: "auto", forwardId: "socks", status: { state: "running", port: 50123 } } },
    }));
    expect(row().textContent).toContain("localhost:50123");
    expect(row().querySelector('button[aria-label="Copy localhost:50123"]')).not.toBeNull();
  } finally {
    act(() => root.unmount());
    container.remove();
    forwardsStore.setState({ states: {} });
    vi.unstubAllGlobals();
  }
});

it("offers Automatic for the listening port in the editor", () => {
  startI18n();
  const host: Host = {
    id: "app2",
    name: "App",
    address: "app.example.test",
    port: 22,
    user: "dev",
    auth: { type: "password" },
    jumpHost: null,
    groupId: null,
    forwards: [],
  };
  hostsStore.setState({ tree: { hosts: [host], groups: [] }, status: "ready" });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);

  try {
    act(() => root.render(<TooltipProvider><PortForwardsPanel host={host} /></TooltipProvider>));
    const add = [...container.querySelectorAll("button")].find((button) => button.textContent === "Add Port forward");
    act(() => add!.click());
    const automatic = container.querySelector<HTMLButtonElement>("#forward-form-autoPort")!;
    expect(automatic).not.toBeNull();
    act(() => automatic.click());

    expect(container.querySelector<HTMLInputElement>("#forward-form-bindPort")!.disabled).toBe(true);
    expect(container.querySelector("[data-forward-description]")?.textContent).toMatch(
      /^Connections to localhost:auto on this computer .* This computer chooses the port each time it starts\./,
    );
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("tells a rule waiting for a program from a running one, with the last connect error", () => {
  startI18n();
  const host: Host = {
    id: "lazy",
    name: "Lazy",
    address: "lazy.example.test",
    port: 22,
    user: "dev",
    auth: { type: "password" },
    jumpHost: null,
    groupId: null,
    forwards: [{
      id: "pg", type: "local", label: "", autoStart: false, onDemand: true,
      bindAddress: "127.0.0.1", bindPort: 15432, remoteHost: "db", remotePort: 5432,
    }],
  };
  hostsStore.setState({ tree: { hosts: [host], groups: [] }, status: "ready" });
  forwardsStore.setState({
    states: { pg: { hostId: "lazy", forwardId: "pg", status: { state: "waiting", port: 15432, lastError: "Authentication failed" } } },
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);

  try {
    act(() => root.render(<TooltipProvider><PortForwardsPanel host={host} /></TooltipProvider>));
    const row = () => container.querySelector("li")!;
    expect(row().textContent).toContain("Waiting");
    expect(row().textContent).toContain("On demand");
    expect(row().textContent).toContain("Authentication failed");
    expect(row().querySelector('button[aria-label="Copy localhost:15432"]')).not.toBeNull();
    expect([...row().querySelectorAll("button")].some((button) => button.textContent === "Stop")).toBe(true);

    act(() => forwardsStore.setState({
      states: { pg: { hostId: "lazy", forwardId: "pg", status: { state: "running", port: 15432 } } },
    }));
    expect(row().textContent).toContain("Running");
    expect(row().textContent).not.toContain("Waiting");
    expect(row().textContent).not.toContain("Authentication failed");
  } finally {
    act(() => root.unmount());
    container.remove();
    forwardsStore.setState({ states: {} });
    vi.unstubAllGlobals();
  }
});

it("offers on demand only for rules that listen on this computer", () => {
  startI18n();
  const host: Host = {
    id: "app3",
    name: "App",
    address: "app.example.test",
    port: 22,
    user: "dev",
    auth: { type: "password" },
    jumpHost: null,
    groupId: null,
    forwards: [],
  };
  hostsStore.setState({ tree: { hosts: [host], groups: [] }, status: "ready" });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);

  try {
    act(() => root.render(<TooltipProvider><PortForwardsPanel host={host} /></TooltipProvider>));
    const add = [...container.querySelectorAll("button")].find((button) => button.textContent === "Add Port forward");
    act(() => add!.click());
    const onDemand = container.querySelector<HTMLButtonElement>("#forward-form-onDemand")!;
    expect(onDemand).not.toBeNull();
    act(() => onDemand.click());
    // Starting "with the connect" means little for it: it starts with the app.
    expect(container.querySelector("form")?.textContent).toContain("Start when SSH Astra opens");

    const remote = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
      .find((button) => button.textContent === "Remote");
    act(() => remote!.click());
    expect(container.querySelector("#forward-form-onDemand")).toBeNull();
    expect(container.querySelector("form")?.textContent).toContain("Start when connected");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
