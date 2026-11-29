import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { hostsStore } from "@/features/hosts/hostsStore";
import { terminalSetting } from "@/features/terminal/terminal-prefs";
import { privacyModeSetting } from "@/features/workspace/privacy-mode";
import { startI18n } from "@/i18n";
import type { ConnectPrompt, PromptAnswer } from "@/lib/ipc/connect";
import type { HostRunMessage, HostRunRequest } from "@/lib/ipc/host-run";
import type { Host } from "@/lib/ipc/hosts";
import type { Snippet } from "@/lib/ipc/snippets";
import { getSetting, setSetting } from "@/lib/storage";
import { HostRunDialog, type HostRunApi } from "./HostRunDialog";

beforeAll(startI18n);

const host = (id: string, address: string, tags: string[] = []): Host => ({
  id, name: id, address, port: 22, user: "deploy", auth: { type: "password" }, jumpHost: null, groupId: null, forwards: [], tags,
});
const snippet = (command: string): Snippet => ({ id: "s", name: "Check", command, group: null, hostIds: [], sendEnter: true });

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const original = hostsStore.getState().tree;
const terminalPrefs = getSetting(terminalSetting);

/** A fake backend: the test sends each Host's messages itself. */
function fakeApi() {
  const runs: {
    request: HostRunRequest;
    send(message: HostRunMessage): void;
    ask(prompt: ConnectPrompt): Promise<PromptAnswer>;
    finish(): Promise<void>;
  }[] = [];
  const api: HostRunApi = {
    runOnHosts: vi.fn((request, onMessage, ask) => new Promise<void>((resolve) => {
      runs.push({
        request,
        send: (message) => act(() => onMessage(message)),
        ask: (prompt) => {
          let answer!: Promise<PromptAnswer>;
          act(() => { answer = ask(prompt); });
          return answer;
        },
        finish: () => act(async () => resolve()),
      });
    })),
    stopHostRun: vi.fn(async () => {}),
    writeClipboardText: vi.fn(async () => {}),
  };
  return { api, runs };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  hostsStore.setState({
    tree: {
      groups: [],
      hosts: [host("web-01", "10.20.30.41", ["prod"]), host("db-01", "10.20.30.42", ["prod"]), host("dev", "10.20.30.43")],
    },
  });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  hostsStore.setState({ tree: original });
  setSetting(terminalSetting, terminalPrefs);
  setSetting(privacyModeSetting, false);
  vi.unstubAllGlobals();
});

const button = (name: string | RegExp) => {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button, [role=radio]")]
    .find((element) => typeof name === "string" ? element.textContent?.trim() === name || element.getAttribute("aria-label") === name : name.test(element.textContent ?? ""));
  if (!found) throw new Error(`no button ${String(name)} in ${document.body.textContent}`);
  return found;
};
const click = (name: string | RegExp) => act(() => button(name).click());
const select = (label: string, value: string) => act(() => {
  const element = [...document.querySelectorAll("label")].find((l) => l.textContent?.includes(label))?.querySelector("select");
  if (!element) throw new Error(`no select ${label}`);
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event("change", { bubbles: true }));
});

function open(command: string, api: HostRunApi) {
  act(() => root.render(<TooltipProvider><HostRunDialog snippet={snippet(command)} api={api} onClose={() => {}} /></TooltipProvider>));
}

it("sends each Host of a Tag its own command and shows each Host's output, exit code or failure", async () => {
  const { api, runs } = fakeApi();
  open("ping -c 1 ${@address}", api);
  click("Tag");
  select("Tag", "prod");
  click("Run on 2 Hosts");

  expect(runs).toHaveLength(1);
  expect(runs[0]!.request.targets).toEqual([
    { hostId: "web-01", command: "ping -c 1 10.20.30.41" },
    { hostId: "db-01", command: "ping -c 1 10.20.30.42" },
  ]);
  expect(runs[0]!.request.timeoutSeconds).toBe(60);

  runs[0]!.send({ type: "running", hostId: "web-01" });
  runs[0]!.send({ type: "finished", hostId: "web-01", exitCode: 0, stdout: "1 packets received\n", stderr: "" });
  runs[0]!.send({ type: "failed", hostId: "db-01", error: { kind: "unreachable", message: "cannot reach the host: refused" } });
  await runs[0]!.finish();

  const text = document.body.textContent!;
  expect(text).toContain("1 packets received");
  expect(text).toContain("Exit code 0");
  expect(text).toContain("cannot reach the host: refused");
  expect(text).toContain("1 of 2 succeeded");
});

it("always asks about a dangerous command going to several Hosts, even with the question turned off", () => {
  setSetting(terminalSetting, { ...terminalPrefs, confirmDangerousCommands: false });
  const { api, runs } = fakeApi();
  open("rm -rf /tmp/cache", api);
  click("web-01");
  click("db-01");
  click("Run on 2 Hosts");

  expect(runs).toHaveLength(0);
  expect(document.body.textContent).toContain("Send dangerous commands?");
  expect(document.body.textContent).toContain("2 Hosts");
  click("Send anyway");
  expect(runs).toHaveLength(1);
});

it("hides addresses in the results in privacy mode, and copies the real text", async () => {
  setSetting(privacyModeSetting, true);
  const { api, runs } = fakeApi();
  open("ip addr", api);
  click("web-01");
  click("Run on 1 Host");
  runs[0]!.send({ type: "finished", hostId: "web-01", exitCode: 0, stdout: "inet 10.20.30.41/24\n", stderr: "" });
  await runs[0]!.finish();

  expect(document.body.textContent).not.toContain("10.20.30.41");
  await act(async () => button("Copy all results").click());
  expect(api.writeClipboardText).toHaveBeenCalledWith(expect.stringContaining("inet 10.20.30.41/24"));
});

it("asks the connects' questions one at a time, and stopping refuses the ones left", async () => {
  const { api, runs } = fakeApi();
  open("uptime", api);
  click("web-01");
  click("dev");
  click("Run on 2 Hosts");
  const hostKey = (id: number, host: string): ConnectPrompt =>
    ({ type: "hostKey", id, host, port: 22, algorithm: "ssh-ed25519", fingerprint: "SHA256:abc" });
  const first = runs[0]!.ask(hostKey(1, "10.20.30.41"));
  const second = runs[0]!.ask(hostKey(2, "10.20.30.43"));

  expect(document.querySelectorAll("[role=dialog]")).toHaveLength(2);
  click("Stop");

  expect(api.stopHostRun).toHaveBeenCalledWith(runs[0]!.request.runId);
  expect(await first).toEqual({ type: "hostKey", decision: "reject" });
  expect(await second).toEqual({ type: "hostKey", decision: "reject" });
  expect(document.querySelectorAll("[role=dialog]")).toHaveLength(1);
});

it("asks a Snippet's variables once for every Host", () => {
  const { api, runs } = fakeApi();
  open("systemctl restart ${service}", api);
  click("web-01");
  click("dev");
  click("Run on 2 Hosts");
  act(() => {
    const input = document.querySelector<HTMLInputElement>("form input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "nginx");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  click("Run");

  expect(runs[0]!.request.targets.map((target) => target.command)).toEqual(["systemctl restart nginx", "systemctl restart nginx"]);
});
